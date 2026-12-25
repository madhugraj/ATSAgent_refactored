from __future__ import annotations

import json
import logging
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from pydantic import BaseModel

from app.contracts_gen import agent_reasoning_contract as contract
from app.contracts_gen.service_identity_contract import ServiceRequestHeaders

GOLDEN = Path(__file__).resolve().parent / "golden"
PREPARE: dict[str, Any] = json.loads((GOLDEN / "agent-prepare-request.json").read_text("utf-8"))
SECRET = "candidate-secret-text"


@pytest.mark.parametrize(
    ("file", "model"),
    [
        ("agent-prepare-request", contract.AgentPrepareRequest),
        ("agent-prepare-reply", contract.AgentPrepareReply),
        ("agent-next-request", contract.AgentNextRequest),
        ("agent-next-reply", contract.AgentNextReply),
        ("service-request-headers", ServiceRequestHeaders),
    ],
)
def test_contract_samples(file: str, model: type[BaseModel]) -> None:
    golden = json.loads((GOLDEN / f"{file}.json").read_text("utf-8"))
    assert model.model_validate(golden).model_dump(mode="json", by_alias=True) == golden


def test_health_needs_no_token(client: TestClient) -> None:
    assert client.get("/healthz", headers={"authorization": ""}).json() == {"ok": True}


@pytest.mark.parametrize("path", ["/v1/prepare", "/v1/next"])
def test_a_token_is_required(client: TestClient, path: str) -> None:
    for given in ("", "Bearer wrong"):
        assert client.post(path, json=PREPARE, headers={"authorization": given}).status_code == 401


def test_no_configured_token_accepts_nothing(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("SERVICE_TOKENS", "")
    assert client.post("/v1/prepare", json=PREPARE).status_code == 401


def test_an_organisation_is_required(client: TestClient) -> None:
    assert client.post("/v1/prepare", json=PREPARE, headers={"x-org-id": "x"}).status_code == 400


def test_unknown_agent_and_other_version(client: TestClient) -> None:
    assert client.post("/v1/prepare", json=PREPARE | {"agent": "no_such_agent"}).status_code == 404
    assert client.post("/v1/prepare", json=PREPARE | {"version": "9.9.9"}).status_code == 409


def test_content_is_never_logged_or_repeated(
    client: TestClient, caplog: pytest.LogCaptureFixture
) -> None:
    said = [{"role": "user", "content": SECRET}]
    with caplog.at_level(logging.DEBUG):
        assert client.post("/v1/prepare", json=PREPARE | {"messages": said}).status_code == 200
        bad = client.post("/v1/prepare", json=PREPARE | {"messages": SECRET})
    assert bad.status_code == 422
    assert SECRET not in bad.text
    assert SECRET not in caplog.text
