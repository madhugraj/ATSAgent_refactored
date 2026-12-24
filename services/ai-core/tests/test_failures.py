"""Slow, broken and oversized provider replies, over a real local connection."""

from __future__ import annotations

import asyncio
import json
import time
from collections.abc import AsyncIterator

import httpx
import pytest

from app import calls, net
from app.contracts_gen.providers_contract import AiCoreAgentRequest, AiCoreJsonRequest
from tests.test_key_safety import CALLS, JSON_CALL

FRAME = (
    b'data: {"choices":[{"delta":{"content":"{}"}}],'
    b'"usage":{"prompt_tokens":3,"completion_tokens":1}}\n'
)


def streaming(*chunks: bytes | float | Exception) -> httpx.AsyncClient:
    """A provider that sends bytes, waits (a number) or breaks off (an error)."""

    async def body() -> AsyncIterator[bytes]:
        for chunk in chunks:
            if isinstance(chunk, Exception):
                raise chunk
            if isinstance(chunk, float):
                await asyncio.sleep(chunk)
            else:
                yield chunk

    return net.new_client(httpx.MockTransport(lambda _r: httpx.Response(200, content=body())))


def json_call(timeout_ms: int = 5000) -> AiCoreJsonRequest:
    return AiCoreJsonRequest.model_validate({**JSON_CALL, "timeoutMs": timeout_ms})


async def test_the_deadline_covers_the_whole_reply() -> None:
    started = time.monotonic()
    got = await calls.generate_json(streaming(FRAME, 30.0, FRAME), json_call(100))
    assert time.monotonic() - started < 5
    assert got["ok"] is False and got["status"] == 502
    assert got["message"] == f"AI request failed: {net.TIMED_OUT}"
    # The provider did the work it reported, so it is still counted.
    assert got["attempts"][0]["usage"]["promptTokens"] == 3


async def test_a_reply_that_breaks_off_is_a_failure_and_sent_once() -> None:
    got = await calls.generate_json(streaming(FRAME, httpx.ReadError("x")), json_call())
    assert got["message"] == f"AI request failed: {net.UNREACHABLE}"
    assert len(got["attempts"]) == 1


async def test_an_oversized_reply_is_cut_off(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(net, "MAX_REPLY_BYTES", 1000)
    got = await calls.generate_json(streaming(*[FRAME] * 50), json_call())
    assert got["message"] == "AI request failed: the reply was too large"


async def test_an_agent_reply_that_breaks_off() -> None:
    req = AiCoreAgentRequest.model_validate(CALLS["agent-step"])
    got = await calls.agent_step(streaming(b"{}", httpx.ReadError("x")), req)
    assert got["ok"] is False and got["message"] == calls.UNPARSED


async def test_text_split_inside_a_character_is_read_whole() -> None:
    frame = {"choices": [{"delta": {"content": '{"a":"தமிழ்👩"}'}}]}
    raw = f"data: {json.dumps(frame, ensure_ascii=False)}\n".encode()
    got = await calls.generate_json(streaming(*[bytes([b]) for b in raw]), json_call())
    assert got["data"] == {"a": "தமிழ்👩"}


async def test_calls_run_side_by_side() -> None:
    started = time.monotonic()
    client = streaming(0.3, FRAME)
    got = await asyncio.gather(*[calls.generate_json(client, json_call()) for _ in range(20)])
    assert all(g["ok"] for g in got) and time.monotonic() - started < 2


async def test_strange_replies_never_crash() -> None:
    shapes = ["null", "5", '"x"', "[]", '{"choices":5}', '{"choices":[5]}', '{"usage":[]}']
    shapes += ['{"content":[1,null]}', '{"candidates":[{"content":{"parts":[1,{"text":5}]}}]}']
    shapes += ['{"error":5}', '{"error":{"message":{"a":1}}}', '{"usageMetadata":7}']
    for provider in ("openai", "anthropic", "google"):
        for shape in shapes:
            for status in (200, 400):
                for text in (shape, f"data: {shape}\n"):
                    config = {**JSON_CALL["config"], "provider": provider}
                    client = net.new_client(
                        httpx.MockTransport(
                            lambda _r, s=status, t=text: httpx.Response(s, text=t)  # type: ignore[misc]
                        )
                    )
                    for research in (True, False):
                        call = {**JSON_CALL, "config": config, "research": research}
                        got = await calls.generate_json(
                            client, AiCoreJsonRequest.model_validate(call)
                        )
                        assert got["attempts"]
                    step = {**CALLS["agent-step"], "config": config}
                    await calls.agent_step(client, AiCoreAgentRequest.model_validate(step))
