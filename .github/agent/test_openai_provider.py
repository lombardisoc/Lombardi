"""Focused safety tests for the OpenAI remediation provider."""

from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

from openai_provider import OpenAIRemediationClient, RepositoryTools


class FunctionCall:
    type = "function_call"
    name = "write_repository_file"
    call_id = "call-protected-path"
    arguments = json.dumps({"path": ".github/workflows/security-remediation.yml", "content": "bad"})


class Response:
    def __init__(self, response_id: str, output: list[object], output_text: str = ""):
        self.id = response_id
        self.output = output
        self.output_text = output_text


class FakeResponses:
    def __init__(self):
        self.requests: list[dict[str, object]] = []
        self.responses = [
            Response("response-1", [FunctionCall()]),
            Response("response-2", [], "No safe remediation was applied."),
        ]

    def create(self, **kwargs: object) -> Response:
        self.requests.append(kwargs)
        return self.responses.pop(0)


class FakeClient:
    def __init__(self):
        self.responses = FakeResponses()


class OpenAIProviderTests(unittest.TestCase):
    def test_repository_tools_reject_protected_paths(self) -> None:
        tools = RepositoryTools(Path(__file__).parents[2])
        result = tools.write_file(
            {"path": ".github/agent/agent.py", "content": "blocked"}
        )
        self.assertIn("error", result)

    def test_tool_loop_returns_after_rejected_protected_write(self) -> None:
        repository = Path(__file__).parents[2]
        client = OpenAIRemediationClient(repository)
        fake_client = FakeClient()
        client._client = lambda: (fake_client, "test")  # type: ignore[method-assign]

        result = client.run("Attempt only an allowed remediation.")

        self.assertEqual(result.auth_mode, "test")
        self.assertEqual(result.tool_call_count, 1)
        self.assertEqual(result.summary, "No safe remediation was applied.")
        self.assertEqual(len(fake_client.responses.requests), 2)
        tool_output = fake_client.responses.requests[1]["input"][-1]
        self.assertIn("protected", tool_output["output"])


if __name__ == "__main__":
    unittest.main()
