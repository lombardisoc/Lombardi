"""Minimal, non-interactive GitHub Copilot CLI adapter."""

from __future__ import annotations

import os
import subprocess
from pathlib import Path


class CopilotError(RuntimeError):
    """Raised when Copilot cannot complete the remediation request."""


class CopilotClient:
    def __init__(self, repository: Path, executable: str = "copilot", timeout_seconds: int = 900):
        self.repository = repository.resolve()
        self.executable = executable
        self.timeout_seconds = timeout_seconds

    def run(self, prompt: str) -> str:
        token = os.environ.get("COPILOT_GITHUB_TOKEN", "").strip()
        if not token:
            raise CopilotError(
                "COPILOT_GITHUB_TOKEN is required. Add a fine-grained COPILOT_TOKEN secret "
                "with the Copilot Requests account permission and no repository write permissions."
            )

        isolated_home = self.repository / ".security-poc" / "copilot-home"
        isolated_home.mkdir(parents=True, exist_ok=True)

        arguments = [
            self.executable,
            "-p",
            prompt,
            "-s",
            "--no-ask-user",
            "--allow-tool=read",
            "--allow-tool=search",
            "--allow-tool=write",
            "--allow-tool=shell(npm:*)",
            "--allow-tool=shell(npx:*)",
            "--allow-tool=shell(pnpm:*)",
            "--allow-tool=shell(yarn:*)",
            "--allow-tool=shell(python:*)",
            "--allow-tool=shell(pip:*)",
            "--allow-tool=shell(mvn:*)",
            "--allow-tool=shell(./mvnw:*)",
            "--allow-tool=shell(gradle:*)",
            "--allow-tool=shell(./gradlew:*)",
            "--allow-tool=shell(dotnet:*)",
            "--allow-tool=shell(go:*)",
            "--allow-tool=shell(cargo:*)",
            "--deny-tool=shell(git push)",
            "--deny-tool=shell(git commit)",
            "--deny-tool=shell(git reset)",
            "--deny-tool=shell(git clean)",
            "--deny-tool=shell(git checkout)",
            "--deny-tool=shell(gh:*)",
            "--deny-tool=url",
            "--disable-builtin-mcps",
            "--disallow-temp-dir",
            "--no-custom-instructions",
            "--no-remote",
            "--no-remote-export",
            "--no-auto-update",
            "--no-color",
            "--secret-env-vars=COPILOT_GITHUB_TOKEN",
            "-C",
            str(self.repository),
        ]
        environment = {
            "PATH": os.environ.get("PATH", ""),
            "HOME": str(isolated_home),
            "LANG": os.environ.get("LANG", "C.UTF-8"),
            "CI": "true",
            "COPILOT_CACHE_HOME": str(isolated_home / "cache"),
            "COPILOT_GITHUB_TOKEN": token,
        }

        try:
            completed = subprocess.run(
                arguments,
                cwd=self.repository,
                env=environment,
                capture_output=True,
                text=True,
                timeout=self.timeout_seconds,
                check=False,
            )
        except FileNotFoundError as error:
            raise CopilotError("GitHub Copilot CLI is not installed on the runner.") from error
        except subprocess.TimeoutExpired as error:
            raise CopilotError(
                f"GitHub Copilot CLI exceeded the {self.timeout_seconds}-second timeout."
            ) from error

        output = "\n".join(part for part in (completed.stdout, completed.stderr) if part).strip()
        if completed.returncode != 0:
            raise CopilotError(
                f"GitHub Copilot CLI exited with {completed.returncode}: {output[-4000:]}"
            )
        return output
