#!/usr/bin/env python3
"""Read-only Claude agent that produces a migration plan artifact."""

from __future__ import annotations

import argparse
import json
import os
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any


def read_json(path: Path) -> dict[str, Any]:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (FileNotFoundError, json.JSONDecodeError):
        return {}
    return value if isinstance(value, dict) else {}


def findings(scan_dir: Path) -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []
    for report in sorted(scan_dir.glob("**/*.json")):
        for result in read_json(report).get("Results", []) or []:
            for vulnerability in result.get("Vulnerabilities", []) or []:
                items.append({"id": vulnerability.get("VulnerabilityID"), "package": vulnerability.get("PkgName"), "fixed": vulnerability.get("FixedVersion"), "severity": vulnerability.get("Severity")})
            for misconfiguration in result.get("Misconfigurations", []) or []:
                items.append({"id": misconfiguration.get("ID"), "title": misconfiguration.get("Title"), "severity": misconfiguration.get("Severity")})
    return items[:100]


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--framework", required=True)
    parser.add_argument("--scan-dir", required=True)
    parser.add_argument("--output", required=True)
    args = parser.parse_args()

    output = Path(args.output)
    output.parent.mkdir(parents=True, exist_ok=True)
    prompt = """You are a read-only software migration planner. Produce concise Markdown in Spanish with: executive summary, target-state recommendation, phased migration plan, risks, rollback, validation and ownership. Do not propose automatic code changes, do not expose secrets, and distinguish confirmed Trivy evidence from assumptions.\n\nFramework:\n%s\n\nFindings:\n%s""" % (json.dumps(read_json(Path(args.framework)), ensure_ascii=False), json.dumps(findings(Path(args.scan_dir)), ensure_ascii=False))
    payload = {"model": os.environ.get("ANTHROPIC_MODEL", "claude-sonnet-5"), "max_tokens": 2400, "messages": [{"role": "user", "content": prompt}]}
    request = urllib.request.Request("https://api.anthropic.com/v1/messages", data=json.dumps(payload).encode(), headers={"content-type": "application/json", "x-api-key": os.environ["ANTHROPIC_API_KEY"], "anthropic-version": "2023-06-01"}, method="POST")
    try:
        with urllib.request.urlopen(request, timeout=120) as response:
            data = json.loads(response.read().decode())
        text = "\n".join(block.get("text", "") for block in data.get("content", []) if block.get("type") == "text").strip()
        output.write_text(text or "# Plan de migración\n\nNo se recibió contenido del modelo.\n", encoding="utf-8")
    except (KeyError, urllib.error.URLError, urllib.error.HTTPError, json.JSONDecodeError) as error:
        output.write_text(f"# Plan de migración\n\nNo disponible: {error}\n", encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
