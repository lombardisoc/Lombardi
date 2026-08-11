#!/usr/bin/env python3
"""Trivy-to-Claude remediation agent for the GitHub Actions POC."""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import urllib.request
from pathlib import Path
from typing import Any

sys.dont_write_bytecode = True

from anthropic_provider import AnthropicProviderError, AnthropicRemediationClient
from prompts import build_prompt

MAX_FINDINGS = 200
MAX_CONTEXT_FILES = 25
MAX_FILE_CHARS = 8_000
MAX_REGISTRY_BYTES = 256_000
PROTECTED_PREFIXES = (
    ".github/workflows/",
    ".github/agent/",
    ".github/scripts/",
    ".github/skills/",
)


def read_json(path: Path) -> dict[str, Any]:
    if not path.exists():
        return {}
    with path.open(encoding="utf-8") as handle:
        value = json.load(handle)
    return value if isinstance(value, dict) else {}


def compact_findings(report_paths: list[Path]) -> list[dict[str, Any]]:
    findings: list[dict[str, Any]] = []
    for report_path in report_paths:
        report = read_json(report_path)
        for result in report.get("Results", []) or []:
            target = str(result.get("Target", "unknown"))
            for item in result.get("Vulnerabilities", []) or []:
                findings.append(
                    {
                        "kind": "vulnerability",
                        "target": target,
                        "id": item.get("VulnerabilityID"),
                        "package": item.get("PkgName"),
                        "installed_version": item.get("InstalledVersion"),
                        "fixed_version": item.get("FixedVersion"),
                        "severity": item.get("Severity"),
                        "title": item.get("Title"),
                    }
                )
            for item in result.get("Misconfigurations", []) or []:
                metadata = item.get("CauseMetadata") or {}
                findings.append(
                    {
                        "kind": "misconfiguration",
                        "target": target,
                        "id": item.get("ID"),
                        "severity": item.get("Severity"),
                        "title": item.get("Title"),
                        "message": item.get("Message"),
                        "resolution": item.get("Resolution"),
                        "start_line": metadata.get("StartLine"),
                    }
                )
            for item in result.get("Secrets", []) or []:
                findings.append(
                    {
                        "kind": "secret",
                        "target": target,
                        "id": item.get("RuleID"),
                        "severity": item.get("Severity"),
                        "title": item.get("Title"),
                        "start_line": item.get("StartLine"),
                    }
                )
    return findings[:MAX_FINDINGS]


def load_local_skills(repository: Path) -> list[dict[str, str]]:
    skills: list[dict[str, str]] = []
    skills_root = repository / ".github" / "skills"
    for path in sorted(skills_root.glob("**/SKILL.md")):
        skills.append(
            {
                "name": str(path.relative_to(skills_root)),
                "content": path.read_text(encoding="utf-8")[:32_000],
            }
        )
    return skills


def load_registry_skills() -> list[dict[str, str]]:
    registry_url = os.environ.get("SKILLS_REGISTRY_URL", "").strip()
    if not registry_url:
        return []
    if not registry_url.startswith("https://"):
        raise ValueError("SKILLS_REGISTRY_URL must use HTTPS")

    request = urllib.request.Request(registry_url, headers={"Accept": "application/json"})
    registry_token = os.environ.get("SKILLS_REGISTRY_TOKEN", "").strip()
    if registry_token:
        request.add_header("Authorization", f"Bearer {registry_token}")

    with urllib.request.urlopen(request, timeout=15) as response:
        payload = response.read(MAX_REGISTRY_BYTES + 1)
    if len(payload) > MAX_REGISTRY_BYTES:
        raise ValueError("Skills Registry response exceeds the POC size limit")

    decoded = json.loads(payload.decode("utf-8"))
    items = decoded.get("skills", []) if isinstance(decoded, dict) else []
    return [
        {"name": f"registry/{item['name']}", "content": str(item["content"])[:32_000]}
        for item in items
        if isinstance(item, dict) and item.get("name") and item.get("content")
    ]


def relevant_code_context(repository: Path, findings: list[dict[str, Any]]) -> str:
    candidates = {
        "package.json",
        "package-lock.json",
        "pnpm-lock.yaml",
        "yarn.lock",
        "pyproject.toml",
        "requirements.txt",
        "pom.xml",
        "build.gradle",
        "build.gradle.kts",
        "go.mod",
    }
    candidates.update(str(item.get("target", "")) for item in findings)

    sections: list[str] = []
    for relative in sorted(candidates):
        if not relative or relative.startswith("/") or ".." in Path(relative).parts:
            continue
        path = repository / relative
        try:
            path.resolve().relative_to(repository)
        except ValueError:
            continue
        if not path.is_file() or path.stat().st_size > 1_000_000:
            continue
        try:
            content = path.read_text(encoding="utf-8")[:MAX_FILE_CHARS]
        except UnicodeDecodeError:
            continue
        sections.append(f"### {relative}\n<file>\n{content}\n</file>")
        if len(sections) >= MAX_CONTEXT_FILES:
            break
    return "\n\n".join(sections) or "Use repository tools to inspect tracked repository files."


def changed_files(repository: Path) -> list[str]:
    tracked = subprocess.run(
        ["git", "diff", "--name-only", "HEAD"],
        cwd=repository,
        capture_output=True,
        text=True,
        check=True,
    )
    untracked = subprocess.run(
        ["git", "ls-files", "--others", "--exclude-standard"],
        cwd=repository,
        capture_output=True,
        text=True,
        check=True,
    )
    return sorted(
        set(tracked.stdout.splitlines()) | set(untracked.stdout.splitlines())
    )


def write_report(path: Path, payload: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--repository", default=".")
    parser.add_argument("--framework-report", required=True)
    parser.add_argument("--scan-dir", required=True)
    parser.add_argument("--report-output", required=True)
    arguments = parser.parse_args()

    repository = Path(arguments.repository).resolve()
    report_output = Path(arguments.report_output)
    framework = read_json(Path(arguments.framework_report))
    report_paths = sorted(Path(arguments.scan_dir).glob("**/*.json"))
    findings = compact_findings(report_paths)
    secret_findings = [item for item in findings if item.get("kind") == "secret"]
    remediable_findings = [item for item in findings if item.get("kind") != "secret"]

    if not findings:
        write_report(
            report_output,
            {"status": "no_findings", "finding_count": 0, "changed_files": []},
        )
        print("No Trivy findings require remediation.")
        return 0

    if not remediable_findings:
        write_report(
            report_output,
            {
                "status": "manual_secret_attention",
                "finding_count": len(findings),
                "manual_secret_count": len(secret_findings),
                "changed_files": [],
            },
        )
        print(
            "Trivy found possible secrets. Their values and source files are intentionally "
            "excluded from the Claude request; revoke/rotate and remediate them manually."
        )
        return 2

    skills = load_local_skills(repository) + load_registry_skills()
    prompt = build_prompt(
        framework,
        skills,
        remediable_findings,
        relevant_code_context(repository, remediable_findings),
    )
    try:
        anthropic_result = AnthropicRemediationClient(repository).run(prompt)
    except AnthropicProviderError as error:
        write_report(
            report_output,
            {
                "status": "anthropic_error",
                "finding_count": len(findings),
                "remediable_finding_count": len(remediable_findings),
                "manual_secret_count": len(secret_findings),
                "changed_files": changed_files(repository),
                "error": str(error),
            },
        )
        print(f"Claude remediation failed: {error}", file=sys.stderr)
        return 3
    changes = changed_files(repository)
    protected_changes = [
        path for path in changes if path.startswith(PROTECTED_PREFIXES)
    ]
    if protected_changes:
        write_report(
            report_output,
            {
                "status": "rejected_protected_changes",
                "finding_count": len(findings),
                "remediable_finding_count": len(remediable_findings),
                "manual_secret_count": len(secret_findings),
                "changed_files": changes,
                "protected_changes": protected_changes,
            },
        )
        raise RuntimeError(
            "Claude modified protected CI control files: " + ", ".join(protected_changes)
        )

    write_report(
        report_output,
        {
            "status": "changed" if changes else "no_changes",
            "finding_count": len(findings),
            "remediable_finding_count": len(remediable_findings),
            "manual_secret_count": len(secret_findings),
            "changed_files": changes,
            "provider": "anthropic",
            "model": anthropic_result.model,
            "response_id": anthropic_result.response_id,
            "tool_call_count": anthropic_result.tool_call_count,
            "usage": anthropic_result.usage,
            "anthropic_summary": anthropic_result.summary[-4_000:],
        },
    )
    print(anthropic_result.summary)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
