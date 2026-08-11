"""Restricted OpenAI Responses API adapter for security remediation."""

from __future__ import annotations

import json
import os
import subprocess
import urllib.parse
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from openai import APIError, OpenAI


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


class OpenAIProviderError(RuntimeError):
    """Raised when OpenAI authentication or the remediation run fails."""


@dataclass(frozen=True)
class OpenAIResult:
    summary: str
    response_id: str
    model: str
    auth_mode: str
    tool_call_count: int


def _github_actions_oidc_token_provider(audience: str) -> dict[str, Any]:
    request_url = os.environ.get("ACTIONS_ID_TOKEN_REQUEST_URL", "")
    request_token = os.environ.get("ACTIONS_ID_TOKEN_REQUEST_TOKEN", "")
    if not request_url or not request_token:
        raise OpenAIProviderError(
            "OpenAI WIF requires GitHub Actions id-token: write and the GitHub OIDC "
            "request environment. Run this provider inside GitHub Actions."
        )

    def get_token() -> str:
        parsed_url = urllib.parse.urlparse(request_url)
        query = dict(urllib.parse.parse_qsl(parsed_url.query, keep_blank_values=True))
        query["audience"] = audience
        token_url = urllib.parse.urlunparse(
            parsed_url._replace(query=urllib.parse.urlencode(query))
        )
        request = urllib.request.Request(
            token_url,
            headers={"Authorization": f"bearer {request_token}"},
        )
        with urllib.request.urlopen(request, timeout=15) as response:
            payload = json.loads(response.read().decode("utf-8"))
        token = payload.get("value")
        if not isinstance(token, str) or not token:
            raise OpenAIProviderError("GitHub OIDC token response did not include a value.")
        return token

    return {"token_type": "jwt", "get_token": get_token}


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
        return {"path": relative, "content": content[:MAX_READ_CHARS], "truncated": len(content) > MAX_READ_CHARS}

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
        "type": "function",
        "name": "list_repository_files",
        "description": "List tracked, non-sensitive repository files that may be inspected or changed.",
        "strict": True,
        "parameters": {"type": "object", "properties": {}, "required": [], "additionalProperties": False},
    },
    {
        "type": "function",
        "name": "read_repository_file",
        "description": "Read one existing tracked, non-sensitive repository text file.",
        "strict": True,
        "parameters": {
            "type": "object",
            "properties": {"path": {"type": "string"}},
            "required": ["path"],
            "additionalProperties": False,
        },
    },
    {
        "type": "function",
        "name": "write_repository_file",
        "description": "Replace one existing tracked, non-sensitive repository text file with the complete revised content.",
        "strict": True,
        "parameters": {
            "type": "object",
            "properties": {"path": {"type": "string"}, "content": {"type": "string"}},
            "required": ["path", "content"],
            "additionalProperties": False,
        },
    },
]


class OpenAIRemediationClient:
    def __init__(self, repository: Path):
        self.repository = repository.resolve()
        self.model = os.environ.get("OPENAI_MODEL", "gpt-5.6-terra").strip() or "gpt-5.6-terra"

    def _client(self) -> tuple[OpenAI, str]:
        identity_provider_id = os.environ.get("OPENAI_IDENTITY_PROVIDER_ID", "").strip()
        service_account_id = os.environ.get("OPENAI_SERVICE_ACCOUNT_ID", "").strip()
        audience = os.environ.get("OPENAI_WIF_AUDIENCE", "").strip()
        wif_values = (identity_provider_id, service_account_id, audience)
        if any(wif_values):
            if not all(wif_values):
                raise OpenAIProviderError(
                    "OpenAI WIF requires OPENAI_IDENTITY_PROVIDER_ID, "
                    "OPENAI_SERVICE_ACCOUNT_ID, and OPENAI_WIF_AUDIENCE together."
                )
            return (
                OpenAI(
                    workload_identity={
                        "identity_provider_id": identity_provider_id,
                        "service_account_id": service_account_id,
                        "provider": _github_actions_oidc_token_provider(audience),
                    }
                ),
                "github_actions_wif",
            )

        api_key = os.environ.get("OPENAI_API_KEY", "").strip()
        if api_key:
            return OpenAI(api_key=api_key), "api_key_fallback"
        raise OpenAIProviderError(
            "Configure OpenAI WIF variables or the temporary OPENAI_API_KEY fallback."
        )

    def run(self, prompt: str) -> OpenAIResult:
        client, auth_mode = self._client()
        repository_tools = RepositoryTools(self.repository)
        input_items: list[Any] = [{"role": "user", "content": prompt}]
        tool_call_count = 0
        response_id = ""

        try:
            for _ in range(MAX_TOOL_TURNS):
                response = client.responses.create(
                    model=self.model,
                    input=input_items,
                    tools=TOOLS,
                    tool_choice="auto",
                    parallel_tool_calls=False,
                    reasoning={"effort": "medium"},
                    store=False,
                )
                response_id = response.id
                function_calls = [item for item in response.output if item.type == "function_call"]
                if not function_calls:
                    return OpenAIResult(
                        summary=response.output_text,
                        response_id=response_id,
                        model=self.model,
                        auth_mode=auth_mode,
                        tool_call_count=tool_call_count,
                    )

                input_items.extend(response.output)
                for call in function_calls:
                    tool_call_count += 1
                    if tool_call_count > MAX_TOOL_CALLS:
                        raise OpenAIProviderError("OpenAI exceeded the remediation tool-call limit.")
                    try:
                        arguments = json.loads(call.arguments)
                    except json.JSONDecodeError:
                        result = {"error": "tool arguments were not valid JSON"}
                    else:
                        result = repository_tools.call(call.name, arguments)
                    input_items.append(
                        {
                            "type": "function_call_output",
                            "call_id": call.call_id,
                            "output": json.dumps(result, ensure_ascii=False),
                        }
                    )
        except APIError as error:
            raise OpenAIProviderError(f"OpenAI API request failed: {error}") from error

        raise OpenAIProviderError("OpenAI exceeded the remediation turn limit.")
