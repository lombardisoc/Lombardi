"""Focused safety tests for the Anthropic remediation provider."""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

from anthropic_provider import AnthropicRemediationClient, RepositoryTools


class AnthropicProviderTests(unittest.TestCase):
    def test_repository_tools_reject_protected_paths(self) -> None:
        tools = RepositoryTools(Path(__file__).parents[2])
        result = tools.write_file(
            {"path": ".github/agent/agent.py", "content": "blocked"}
        )
        self.assertIn("error", result)

    def test_tool_loop_returns_after_rejected_protected_write(self) -> None:
        repository = Path(__file__).parents[2]
        client = AnthropicRemediationClient(repository)
        responses = [
            {
                "id": "message-1",
                "content": [
                    {
                        "type": "tool_use",
                        "id": "tool-protected-path",
                        "name": "write_repository_file",
                        "input": {
                            "path": ".github/workflows/security-remediation.yml",
                            "content": "bad",
                        },
                    }
                ],
                "usage": {"input_tokens": 10, "output_tokens": 5},
            },
            {
                "id": "message-2",
                "content": [{"type": "text", "text": "No safe remediation was applied."}],
                "usage": {"input_tokens": 20, "output_tokens": 7},
            },
        ]
        calls: list[list[dict[str, object]]] = []

        def fake_request(messages: list[dict[str, object]]) -> dict[str, object]:
            calls.append(messages)
            return responses.pop(0)

        client._request = fake_request  # type: ignore[method-assign]
        result = client.run("Attempt only an allowed remediation.")

        self.assertEqual(result.tool_call_count, 1)
        self.assertEqual(result.summary, "No safe remediation was applied.")
        self.assertEqual(result.usage, {"input_tokens": 20, "output_tokens": 7})
        self.assertEqual(len(calls), 2)
        tool_result = calls[1][-1]["content"][0]
        self.assertIn("protected", tool_result["content"])


if __name__ == "__main__":
    unittest.main()
