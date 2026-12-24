"""This service does what the TypeScript gateway does, checked case by case.

``golden/gateway-recordings.json`` is written by the real gateway
(packages/ai/test/ai-core-recordings.test.ts). For the same call and the same
provider replies, this service must send the same requests, byte for byte,
report the same usage rows and return the same result.

``golden/service-replies.json`` holds what this service answered to each case.
The gateway's own test (packages/ai/test/ai-core-gateway.test.ts) plays those
answers back to the gateway with ai-core switched on. Renew it with
``UPDATE_REPLIES=1 uv run pytest -q tests/test_gateway_parity.py``.
"""

from __future__ import annotations

import base64
import json
import math
import os
from email import message_from_bytes
from email.message import Message
from pathlib import Path
from typing import Any

import httpx
import pytest

from app.contracts_gen import providers_contract as contract
from tests.conftest import Service

GOLDEN = Path(__file__).resolve().parent / "golden" / "gateway-recordings.json"
RECORDINGS: list[dict[str, Any]] = json.loads(GOLDEN.read_text("utf-8"))
ANSWERS_FILE = GOLDEN.with_name("service-replies.json")
ANSWERS: dict[str, Any] = (
    json.loads(ANSWERS_FILE.read_text("utf-8")) if ANSWERS_FILE.exists() else {}
)
RENEWED: dict[str, Any] = {}
REPLIES = {
    "json": contract.AiCoreJsonReply,
    "agent-step": contract.AiCoreAgentReply,
    "embed": contract.AiCoreEmbedReply,
    "transcribe": contract.AiCoreTranscribeReply,
    "models": contract.AiCoreModelsReply,
}


def as_js(value: Any) -> Any:
    """Numbers as JavaScript holds them, so 1 and 1.0 are the same answer."""
    if isinstance(value, bool) or value is None or isinstance(value, str):
        return value
    if isinstance(value, int | float):
        number = float(value)
        return None if math.isinf(number) else number
    if isinstance(value, list):
        return [as_js(v) for v in value]
    return {k: as_js(v) for k, v in value.items()}


def form_fields(request: httpx.Request) -> dict[str, str]:
    head = b"content-type: " + request.headers["content-type"].encode() + b"\r\n\r\n"
    parts = message_from_bytes(head + request.content).get_payload()
    assert isinstance(parts, list)
    named: dict[str, Message] = {}
    for part in parts:
        assert isinstance(part, Message)
        named[str(part.get_param("name", header="content-disposition"))] = part
    assert set(named) == {"model", "file"}
    model, audio = named["model"].get_payload(decode=True), named["file"].get_payload(decode=True)
    assert isinstance(model, bytes) and isinstance(audio, bytes)
    return {
        "model": model.decode(),
        "filename": named["file"].get_filename() or "",
        "contentType": named["file"].get_content_type(),
        "base64": base64.b64encode(audio).decode(),
    }


def result_of(call: str, body: dict[str, Any], request: dict[str, Any]) -> dict[str, Any] | Any:
    """This service's reply, in the shape the gateway returns to its callers."""
    if call == "models":
        return sorted(body["models"], key=lambda m: str(m["id"]))
    if not body["ok"]:
        return {"ok": False, "status": body["status"], "message": body["message"]}
    used = body["attempts"][-1]["usage"] if body["attempts"] else None
    config = request["config"]
    if call == "json":
        out = {"ok": True, "data": body["data"], "usage": used}
        out |= {"model": config["model"], "provider": config["provider"]}
        return out | ({"grounded": body["grounded"]} if request["research"] else {})
    if call == "agent-step":
        calls = [{k: v for k, v in c.items() if v is not None} for c in body["toolCalls"]]
        return {
            "ok": True,
            "text": body["text"],
            "toolCalls": calls,
            "stopReason": body["stopReason"],
            "usage": used,
        }
    if call == "embed":
        return {"ok": True, "vectors": body["vectors"]}
    return {"ok": True, "transcript": body["transcript"], "usage": used}


def ledger_rows(body: dict[str, Any]) -> list[dict[str, Any]]:
    """The usage-ledger rows the gateway will write from ``attempts``."""
    empty = {"promptTokens": 0, "completionTokens": 0, "totalTokens": 0}
    return [
        {
            "status": a["status"],
            "attempt": a["attempt"],
            **(a["usage"] or empty),
            "grounded": a["grounded"],
            "message": a["message"],
        }
        for a in body.get("attempts", [])
    ]


@pytest.mark.parametrize("case", RECORDINGS, ids=[r["name"] for r in RECORDINGS])
def test_same_as_the_gateway(case: dict[str, Any], service: Service) -> None:
    sent: list[httpx.Request] = []
    replies = iter(case["replies"])

    def provider(request: httpx.Request) -> httpx.Response:
        sent.append(request)
        reply = next(replies)
        if reply.get("fails") == "timeout":
            raise TimeoutError
        if reply.get("fails") == "network":
            raise httpx.ConnectError("secret detail")
        return httpx.Response(reply["status"], content=reply["body"].encode("utf-8"))

    with service(provider) as client:
        response = client.post(f"/v1/{case['call']}", json=case["request"])
    assert response.status_code == 200
    body = response.json()
    REPLIES[case["call"]].model_validate(body)
    kept = body | {"attempts": [a | {"durationMs": 5} for a in body.get("attempts", [])]}
    if os.environ.get("UPDATE_REPLIES"):
        RENEWED[case["name"]] = kept
    else:
        assert ANSWERS[case["name"]] == kept

    assert len(sent) == len(case["sent"])
    for request, expected in zip(sent, case["sent"], strict=True):
        assert request.method == expected["method"]
        assert str(request.url) == expected["url"]
        for name, value in expected["headers"].items():
            assert request.headers[name] == value
        if "body" in expected:
            assert request.content.decode("utf-8") == expected["body"]
        if "form" in expected:
            assert form_fields(request) == expected["form"]

    want = case["result"]
    if case["call"] == "models":
        want = sorted(want, key=lambda m: str(m["id"]))
    if case["call"] == "transcribe" and want["ok"]:
        want = {k: want[k] for k in ("ok", "transcript", "usage") if k in want}
    if case["call"] == "embed" and not want["ok"]:
        # The gateway leaves the status out when there was no HTTP answer.
        want = {"status": 502, **want}
    assert as_js(result_of(case["call"], body, case["request"])) == as_js(want)
    if case["call"] != "models":
        assert as_js(ledger_rows(body)) == as_js(case["ledger"])


def test_every_kind_of_call_is_covered() -> None:
    assert {r["call"] for r in RECORDINGS} == set(REPLIES)
    assert len(RECORDINGS) >= 250


def test_the_answers_file_has_every_case() -> None:
    if os.environ.get("UPDATE_REPLIES"):
        lines = (f"{json.dumps(name)}: {json.dumps(body)}" for name, body in RENEWED.items())
        ANSWERS_FILE.write_text("{\n" + ",\n".join(lines) + "\n}\n", "utf-8")
        return
    assert list(ANSWERS) == [r["name"] for r in RECORDINGS]
