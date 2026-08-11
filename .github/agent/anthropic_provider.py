"""Restricted Anthropic Messages API adapter for security remediation."""

from __future__ import annotations

import json
import os
import subprocess
import urllib.error
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Any


ANTHROPIC_MESSAGES_URL = "https://api.anthropic.com/v1/messages"
ANTHROPIC_API_VERSION = "2023-06-01"
# Claude API model identifiers are provider-managed snapshots. Keep this as a
# current alias and allow the repository variable to pin a different model.
DEFAULT_MODEL = "claude-sonnet-5"
MAX_TOOL_TURNS = 12
MAX_TOOL_CALLS = 40
MAX_FILE_BYTES = 1_000_000
MAX_READ_CHARS = 20_000
MAX_LISTED_FILES = 250
PROTECTED_PREFIXES = (
    ".github/workflows/",
    ".github/agent/",
    ".github/scripts/",
    ".github/skills/",
    ".git/",
    ".security-poc/",
    "reports/",
)
SENSITIVE_SUFFIXES = (".pem", ".key", ".p12", ".pfx")


class AnthropicProviderError(RuntimeError):
    """Raised when Anthropic authentication or the remediation run fails."""


@dataclass(frozen=True)
class AnthropicResult:
    summary: str
    response_id: str
    model: str
    tool_call_count: int
    usage: dict[str, int]


class RepositoryTools:
    """Validates every model-requested repository read or write."""

    def __init__(self, repository: Path):
        self.repository = repository.resolve()

    def _relative_path(self, value: Any) -> tuple[str | None, str | None]:
        if not isinstance(value, str) or not value or "\x00" in value:
            return None, "path must be a non-empty string"
        relative = Path(value)
        if relative.is_absolute() or ".." in relative.parts:
            return None, "path must stay inside the repository"
        normalized = relative.as_posix()
        if normalized == "." or normalized.startswith("./"):
            return None, "path must be a repository-relative file path"
        if normalized.startswith(PROTECTED_PREFIXES):
            return None, "path is a protected control or temporary path"
        filename = relative.name.lower()
        if filename.startswith(".env") or filename.endswith(SENSITIVE_SUFFIXES):
            return None, "path may contain a secret and cannot be accessed"
        resolved = (self.repository / relative).resolve()
        try:
            resolved.relative_to(self.repository)
        except ValueError:
            return None, "path escapes the repository"
        return normalized, None

    def _tracked_file(self, relative: str) -> tuple[Path | None, str | None]:
        path = self.repository / relative
        if path.is_symlink() or not path.is_file():
            return None, "path must be an existing regular file"
        if path.stat().st_size > MAX_FILE_BYTES:
            return None, "file exceeds the remediation size limit"
        tracked = subprocess.run(
            ["git", "ls-files", "--error-unmatch", "--", relative],
            cwd=self.repository,
            capture_output=True,
            text=True,
            check=False,
        )
        if tracked.returncode != 0:
            return None, "only existing tracked files may be modified"
        return path, None

    def list_files(self) -> dict[str, Any]:
        completed = subprocess.run(
            ["git", "ls-files"],
            cwd=self.repository,
            capture_output=True,
            text=True,
            check=True,
        )
        files = []
        for relative in completed.stdout.splitlines():
            normalized, error = self._relative_path(relative)
            if not error and normalized:
                files.append(normalized)
            if len(files) >= MAX_LISTED_FILES:
                break
        return {"files": files, "truncated": len(files) == MAX_LISTED_FILES}

    def read_file(self, arguments: dict[str, Any]) -> dict[str, Any]:
        relative, error = self._relative_path(arguments.get("path"))
        if error or not relative:
            return {"error": error}
        path, error = self._tracked_file(relative)
        if error or not path:
            return {"error": error}
        try:
            content = path.read_text(encoding="utf-8")
        except UnicodeDecodeError:
            return {"error": "file is not UTF-8 text"}
        return {
            "path": relative,
            "content": content[:MAX_READ_CHARS],
            "truncated": len(content) > MAX_READ_CHARS,
        }

    def write_file(self, arguments: dict[str, Any]) -> dict[str, Any]:
        relative, error = self._relative_path(arguments.get("path"))
        content = arguments.get("content")
        if error or not relative:
            return {"error": error}
        if not isinstance(content, str):
            return {"error": "content must be a string"}
        if len(content.encode("utf-8")) > MAX_FILE_BYTES:
            return {"error": "content exceeds the remediation size limit"}
        path, error = self._tracked_file(relative)
        if error or not path:
            return {"error": error}
        path.write_text(content, encoding="utf-8")
        return {"path": relative, "written": True, "bytes": len(content.encode("utf-8"))}

    def call(self, name: str, arguments: dict[str, Any]) -> dict[str, Any]:
        if name == "list_repository_files":
            return self.list_files()
        if name == "read_repository_file":
            return self.read_file(arguments)
        if name == "write_repository_file":
            return self.write_file(arguments)
        return {"error": f"unsupported tool: {name}"}


TOOLS: list[dict[str, Any]] = [
    {
        "name": "list_repository_files",
        "description": "List tracked, non-sensitive repository files that may be inspected or changed.",
        "input_schema": {"type": "object", "properties": {}, "required": [], "additionalProperties": False},
    },
    {
        "name": "read_repository_file",
        "description": "Read one existing tracked, non-sensitive repository text file.",
        "input_schema": {
            "type": "object",
            "properties": {"path": {"type": "string"}},
            "required": ["path"],
            "additionalProperties": False,
        },
    },
    {
        "name": "write_repository_file",
        "description": "Replace one existing tracked, non-sensitive repository text file with the complete revised content.",
        "input_schema": {
            "type": "object",
            "properties": {"path": {"type": "string"}, "content": {"type": "string"}},
            "required": ["path", "content"],
            "additionalProperties": False,
        },
    },
]


class AnthropicRemediationClient:
    def __init__(self, repository: Path):
        self.repository = repository.resolve()
        self.api_key = os.environ.get("ANTHROPIC_API_KEY", "").strip()
        self.model = os.environ.get("ANTHROPIC_MODEL", DEFAULT_MODEL).strip() or DEFAULT_MODEL

    def _request(self, messages: list[dict[str, Any]]) -> dict[str, Any]:
        if not self.api_key:
            raise AnthropicProviderError(
                "ANTHROPIC_API_KEY is required. Add it as a GitHub Actions secret; "
                "do not grant it GitHub permissions."
            )
        payload = {
            "model": self.model,
            "max_tokens": 4096,
            "messages": messages,
            "tools": TOOLS,
            "tool_choice": {"type": "auto", "disable_parallel_tool_use": True},
        }
        request = urllib.request.Request(
            ANTHROPIC_MESSAGES_URL,
            data=json.dumps(payload).encode("utf-8"),
            headers={
                "content-type": "application/json",
                "x-api-key": self.api_key,
                "anthropic-version": ANTHROPIC_API_VERSION,
            },
            method="POST",
        )
        try:
            with urllib.request.urlopen(request, timeout=120) as response:
                body = response.read().decode("utf-8")
        except urllib.error.HTTPError as error:
            details = error.read().decode("utf-8", errors="replace")[-2_000:]
            raise AnthropicProviderError(
                f"Anthropic API returned HTTP {error.code}: {details}"
            ) from error
        except urllib.error.URLError as error:
            raise AnthropicProviderError(f"Anthropic API request failed: {error.reason}") from error
        try:
            result = json.loads(body)
        except json.JSONDecodeError as error:
            raise AnthropicProviderError("Anthropic API returned invalid JSON.") from error
        if not isinstance(result, dict):
            raise AnthropicProviderError("Anthropic API returned an invalid response payload.")
        return result

    def run(self, prompt: str) -> AnthropicResult:
        repository_tools = RepositoryTools(self.repository)
        messages: list[dict[str, Any]] = [{"role": "user", "content": prompt}]
        tool_call_count = 0
        response_id = ""
        usage: dict[str, int] = {}

        for _ in range(MAX_TOOL_TURNS):
            response = self._request(messages)
            response_id = str(response.get("id", ""))
            response_usage = response.get("usage", {})
            if isinstance(response_usage, dict):
                usage = {
                    key: value
                    for key, value in response_usage.items()
                    if isinstance(key, str) and isinstance(value, int)
                }
            content = response.get("content", [])
            if not isinstance(content, list):
                raise AnthropicProviderError("Anthropic API response did not include content blocks.")
            tool_calls = [
                block
                for block in content
                if isinstance(block, dict) and block.get("type") == "tool_use"
            ]
            if not tool_calls:
                summary = "\n".join(
                    str(block.get("text", ""))
                    for block in content
                    if isinstance(block, dict) and block.get("type") == "text"
                ).strip()
                return AnthropicResult(
                    summary=summary,
                    response_id=response_id,
                    model=self.model,
                    tool_call_count=tool_call_count,
                    usage=usage,
                )

            messages.append({"role": "assistant", "content": content})
            tool_results: list[dict[str, Any]] = []
            for call in tool_calls:
                tool_call_count += 1
                if tool_call_count > MAX_TOOL_CALLS:
                    raise AnthropicProviderError("Anthropic exceeded the remediation tool-call limit.")
                name = call.get("name")
                arguments = call.get("input")
                if not isinstance(name, str) or not isinstance(arguments, dict):
                    result = {"error": "invalid tool call from Anthropic"}
                else:
                    result = repository_tools.call(name, arguments)
                tool_results.append(
                    {
                        "type": "tool_result",
                        "tool_use_id": str(call.get("id", "")),
                        "content": json.dumps(result, ensure_ascii=False),
                        "is_error": "error" in result,
                    }
                )
            messages.append({"role": "user", "content": tool_results})

        raise AnthropicProviderError("Anthropic exceeded the remediation turn limit.")
