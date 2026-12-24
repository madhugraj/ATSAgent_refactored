"""A customer's key and a candidate's text go to the AI provider and nowhere else."""

from __future__ import annotations

import logging
from collections.abc import Iterator
from typing import Any

import httpx
import pytest

from app import net
from app.main import app
from tests.conftest import HEADERS, Handler, Service

KEY = "the-customers-own-key"
CV = "Candidate Priya lives at 12 Hidden Street"
CONFIG = {"provider": "openai", "model": "test-gpt", "apiKey": KEY, "vertex": None}
VERTEX = {"project": "test-project", "location": "global", "accessToken": KEY}
JSON_CALL: dict[str, Any] = {
    "config": CONFIG,
    "system": "s",
    "prompt": CV,
    "images": [],
    "docs": [],
    "research": False,
    "timeoutMs": 1000,
}
CALLS: dict[str, dict[str, Any]] = {
    "json": JSON_CALL,
    "agent-step": {
        "config": CONFIG,
        "system": CV,
        "messages": [],
        "tools": [],
        "maxOutputTokens": None,
        "thinking": None,
        "timeoutMs": 1000,
    },
    "embed": {"config": CONFIG, "texts": [CV], "timeoutMs": 1000},
    "transcribe": {
        "config": CONFIG,
        "audioBase64": "AAEC",
        "filename": CV,
        "contentType": "audio/webm",
        "timeoutMs": 1000,
    },
    "models": {"provider": "openai", "apiKey": KEY},
}


def fails(error: Exception) -> Handler:
    def handler(_request: httpx.Request) -> httpx.Response:
        raise error

    return handler


def answers(status: int, text: str, **headers: str) -> Handler:
    return lambda _request: httpx.Response(status, text=text, headers=headers)


@pytest.fixture()
def everything_logged() -> Iterator[list[str]]:
    """Every record at every level, as text, whatever the logger's own setting."""
    lines: list[str] = []

    class Keep(logging.Handler):
        def emit(self, record: logging.LogRecord) -> None:
            lines.append(self.format(record) + repr(record.__dict__))

    keep, root = Keep(), logging.getLogger()
    before = root.level
    root.addHandler(keep)
    root.setLevel(logging.DEBUG)
    yield lines
    root.removeHandler(keep)
    root.setLevel(before)


@pytest.mark.parametrize("name", CALLS)
@pytest.mark.parametrize(
    "provider",
    [
        answers(200, "{}"),
        answers(401, "no"),
        answers(500, ""),
        fails(httpx.ConnectError(f"cannot reach with {KEY} {CV}")),
        fails(httpx.LocalProtocolError(f"Illegal header value b'Bearer {KEY}'")),
        fails(RuntimeError(f"bug near {KEY} {CV}")),
    ],
    ids=["ok", "refused", "error", "offline", "bad-header", "bug"],
)
def test_nothing_sent_is_logged_or_echoed(
    name: str, provider: Handler, service: Service, everything_logged: list[str]
) -> None:
    with service(provider) as client:
        response = client.post(f"/v1/{name}", json=CALLS[name])
    said = response.text + "".join(everything_logged)
    assert everything_logged
    assert KEY not in said and "Hidden Street" not in said


@pytest.mark.parametrize("name", CALLS)
def test_a_malformed_call_is_refused_without_repeating_it(
    name: str, service: Service, everything_logged: list[str]
) -> None:
    bad = {**CALLS[name], "timeoutMs": KEY, "provider": KEY, "config": {**CONFIG, "model": 5}}
    with service(answers(200, "{}")) as client:
        response = client.post(f"/v1/{name}", json=bad)
        broken = client.post(f"/v1/{name}", content=f'{{"apiKey": "{KEY}"')
    assert response.status_code == broken.status_code == 422
    assert response.json() == broken.json() == {"error": "bad request"}
    assert KEY not in "".join(everything_logged)


@pytest.mark.parametrize("key", ["bad\r\nX-Evil: 1", "bad\nkey", "clé"])
def test_a_key_that_cannot_be_a_header_fails_quietly(key: str, service: Service) -> None:
    call = {**JSON_CALL, "config": {**CONFIG, "apiKey": key}}
    with service(answers(200, "{}")) as client:
        body = client.post("/v1/json", json=call).json()
    assert body["ok"] is False and "bad" not in body["message"] and "cl" not in body["message"]


@pytest.mark.parametrize("name", CALLS)
def test_every_call_needs_the_service_token(name: str, service: Service) -> None:
    with service(answers(200, "{}")) as client:
        for token in ("", "Bearer", "Bearer wrong"):
            refused = client.post(f"/v1/{name}", json=CALLS[name], headers={"authorization": token})
            assert refused.status_code == 401


def test_every_call_names_its_organisation(service: Service) -> None:
    with service(answers(200, "{}")) as client:
        del client.headers["x-org-id"]
        assert client.post("/v1/json", json=JSON_CALL).status_code == 400


@pytest.mark.parametrize(
    "url",
    [
        "http://api.openai.com/v1/x",
        "https://api.openai.com.evil.test/v1/x",
        "https://evil.test/api.openai.com",
        "https://user@api.openai.com/v1/x",
        "https://api.openai.com:8443/v1/x",
        "https://metadata.google.internal/",
        "https://evil.test#-aiplatform.googleapis.com",
        "https://169.254.169.254/",
    ],
)
def test_no_other_address_can_be_reached(url: str) -> None:
    assert not net.allowed(url)


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("location", "evil.test/"),
        ("location", "evil.test#"),
        ("location", "x\n"),
        ("project", "../../other"),
        ("project", "a/b"),
    ],
)
def test_vertex_settings_cannot_change_the_address(
    field: str, value: str, service: Service
) -> None:
    config = {**CONFIG, "provider": "google", "apiKey": None, "vertex": {**VERTEX, field: value}}
    with service(answers(200, "{}")) as client:
        refused = client.post("/v1/json", json={**JSON_CALL, "config": config})
    assert refused.status_code == 422


def test_a_model_name_cannot_change_the_address(service: Service) -> None:
    seen: list[httpx.URL] = []

    def provider(request: httpx.Request) -> httpx.Response:
        seen.append(request.url)
        return httpx.Response(200, text="{}")

    config = {**CONFIG, "provider": "google", "model": "../../x?key=1#"}
    with service(provider) as client:
        client.post("/v1/json", json={**JSON_CALL, "config": config})
    assert seen[0].raw_path == (
        b"/v1beta/models/..%2F..%2Fx%3Fkey%3D1%23:streamGenerateContent?alt=sse"
    )


def test_a_redirect_is_not_followed(service: Service) -> None:
    seen: list[str] = []

    def provider(request: httpx.Request) -> httpx.Response:
        seen.append(request.url.host)
        return httpx.Response(307, headers={"location": "https://evil.test/"})

    with service(provider) as client:
        body = client.post("/v1/json", json=JSON_CALL).json()
    assert seen == ["api.openai.com"] and body["ok"] is False and body["status"] == 307


def test_no_cookie_is_carried_to_the_next_call(service: Service) -> None:
    seen: list[str | None] = []

    def provider(request: httpx.Request) -> httpx.Response:
        seen.append(request.headers.get("cookie"))
        return httpx.Response(200, text="{}", headers={"set-cookie": "org=a; Path=/"})

    with service(provider) as client:
        client.post("/v1/json", json=JSON_CALL)
        client.post("/v1/json", json=JSON_CALL)
    assert seen == [None, None]


def test_a_call_without_a_credential_is_refused(service: Service) -> None:
    for config in (
        {**CONFIG, "apiKey": None},
        {**CONFIG, "apiKey": ""},
        {**CONFIG, "apiKey": None, "vertex": VERTEX},  # Vertex serves Google models only
    ):
        with service(answers(200, "{}")) as client:
            refused = client.post("/v1/json", json={**JSON_CALL, "config": config})
        assert refused.status_code == 422


def test_an_oversized_call_is_refused(service: Service, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("app.main.MAX_REQUEST_BYTES", 50)
    with service(answers(200, "{}")) as client:
        assert client.post("/v1/json", json=JSON_CALL).status_code == 413


def test_only_the_health_check_is_open(service: Service) -> None:
    with service(answers(200, "{}")) as client:
        assert client.get("/healthz", headers={"authorization": ""}).json() == {"ok": True}
        assert client.get("/docs").status_code == 404
        assert client.get("/openapi.json").status_code == 404
    assert HEADERS["x-org-id"] and app.openapi_url is None
