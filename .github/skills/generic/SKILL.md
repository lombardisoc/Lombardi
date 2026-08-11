---
name: minimal-security-remediation
description: Safely remediate Trivy findings without unrelated behavior changes.
---

# Minimal Security Remediation

Apply this skill only to findings present in the supplied Trivy reports.

## Dependency findings

- Prefer the lowest patched version compatible with the current declared version range.
- Update both the manifest and its lockfile.
- Do not replace the package manager or perform broad framework migrations.
- If no fixed version exists, leave the dependency unchanged and report the blocker.

## Code and configuration findings

- Correct the exact vulnerable construct at the reported path and line.
- Preserve API contracts and existing runtime behavior whenever possible.
- Never silence the scanner, weaken security configuration, or add an ignore entry as a fix.
- Do not introduce credentials, tokens, example secrets, or environment-specific values.

## Validation expectations

- The repository's install, build, and test commands must continue to pass.
- HIGH and CRITICAL findings must be absent from the post-remediation Trivy reports.
- Changes must remain small enough for a human reviewer to understand in one pull request.

## External registry contract

The POC may additionally load an HTTPS Skills Registry response shaped as:

    {"skills": [{"name": "skill-name", "content": "Markdown instructions"}]}

Registry loading is disabled unless SKILLS_REGISTRY_URL is explicitly configured.
