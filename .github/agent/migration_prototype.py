#!/usr/bin/env python3
"""Creates a minimal, reviewable React migration prototype with Claude."""
from __future__ import annotations
import argparse, json
from pathlib import Path
from anthropic_provider import AnthropicProviderError, AnthropicRemediationClient

def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--repository", default=".")
    parser.add_argument("--framework", required=True)
    parser.add_argument("--report", required=True)
    args = parser.parse_args()
    framework = json.loads(Path(args.framework).read_text(encoding="utf-8"))
    prompt = f"""You are a migration prototype agent. The project metadata is:\n{json.dumps(framework, ensure_ascii=False)}\n\nInspect package.json first. If this is a React application, upgrade React and react-dom to the newest stable version that is compatible with its current build framework and TypeScript setup. Make the smallest required manifest, lockfile, and source compatibility changes. Do not change CI, agent, skill, secret, or workflow files. Do not introduce a new framework, remove features, use prereleases, or perform unrelated refactors. Use repository tools only. Finish with a Spanish summary, migration risks, and rollback instructions. If React is not present or no safe migration can be made, do not change files and explain why."""
    report = Path(args.report)
    report.parent.mkdir(parents=True, exist_ok=True)
    try:
        result = AnthropicRemediationClient(Path(args.repository)).run(prompt)
        report.write_text(json.dumps({"status":"completed","summary":result.summary,"model":result.model,"changed_files":[]}, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    except AnthropicProviderError as error:
        report.write_text(json.dumps({"status":"error","error":str(error)}, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        return 1
    return 0

if __name__ == "__main__":
    raise SystemExit(main())
