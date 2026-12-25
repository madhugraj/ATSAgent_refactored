"""Every case answered as the TypeScript runtime answers it, character for character.

``golden/turns.json`` is written by scripts/agent-reasoning.test.ts, which fails
when the TypeScript side changes. Between them, instructions cannot change on
one side only, or without the version in the agent register.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from app.agents import AGENTS

GOLDEN = Path(__file__).resolve().parent / "golden" / "turns.json"
CASES: list[dict[str, Any]] = json.loads(GOLDEN.read_text("utf-8"))


def without_half_emoji(value: Any) -> Any:
    """JavaScript may cut an emoji in half; Python sends U+FFFD instead."""
    if isinstance(value, str):
        return "".join("\ufffd" if "\ud800" <= c <= "\udfff" else c for c in value)
    if isinstance(value, list):
        return [without_half_emoji(v) for v in value]
    if isinstance(value, dict):
        return {k: without_half_emoji(v) for k, v in value.items()}
    return value


@pytest.mark.parametrize("case", CASES, ids=[c["name"] for c in CASES])
def test_same_answer(case: dict[str, Any], client: TestClient) -> None:
    response = client.post(f"/v1/{case['step']}", json=case["request"])
    assert response.status_code == 200
    assert response.json() == without_half_emoji(case["reply"])


def test_every_agent_here_is_checked() -> None:
    assert {(c["request"]["agent"], c["request"]["version"]) for c in CASES} == {
        (a.type, a.version) for a in AGENTS.values()
    }
