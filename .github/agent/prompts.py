"""Prompt construction for the security remediation POC."""

from __future__ import annotations

import json
from typing import Any


GUARDRAILS = """
You are a security remediation agent running in an isolated GitHub Actions checkout.

Rules:
- Fix only findings supported by the supplied Trivy evidence.
- Prefer the smallest compatible dependency upgrade or code/configuration change.
- Preserve public behavior and existing contracts unless a security fix strictly requires a change.
- Do not add vulnerability ignores, scanner suppressions, blanket lint disables, or skipped tests.
- Do not modify files under .github/workflows, .github/agent, .github/scripts, or .github/skills.
- Do not access GitHub APIs, create commits, push branches, or create pull requests.
- Never print, copy, persist, or inspect environment secrets.
- Secret-scanner findings are deliberately excluded and must be revoked/rotated manually.
- Keep lockfiles synchronized with their manifests.
- Do not perform unrelated refactors, formatting sweeps, dependency migrations, or framework upgrades.
- If a finding cannot be fixed safely, leave it unchanged and explain why in the final response.
""".strip()


def build_prompt(
    framework: dict[str, Any],
    skills: list[dict[str, str]],
    findings: list[dict[str, Any]],
    code_context: str,
) -> str:
    skills_text = "\n\n".join(
        f"### Skill: {skill['name']}\n{skill['content']}" for skill in skills
    )
    return f"""
{GUARDRAILS}

## Detected project
{json.dumps(framework, indent=2, ensure_ascii=False)}

## Loaded remediation skills
{skills_text or "No project-specific skills were supplied."}

## Trivy findings
{json.dumps(findings, indent=2, ensure_ascii=False)}

## Relevant repository context
{code_context}

Use the supplied repository tools to inspect and modify files. You may only modify existing,
tracked source, dependency manifest, lockfile, or configuration files accepted by those tools.
Do not write files by any other means. Finish with a concise summary of changed files, findings
addressed, and any findings intentionally left unresolved.
""".strip()
