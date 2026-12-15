"""Request identity (plan §9 rule 3, 9c B.6): every route but /healthz requires
``x-org-id`` and ``x-request-id``, refuses with a generic 400, and every log
line written for the request carries both ids.
"""

from __future__ import annotations

import json
import logging
import secrets
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest
from starlette.testclient import TestClient

from app import main
from app.contracts_gen.service_identity_contract import ServiceRequestHeaders
from app.main import app
from app.request_identity import install_log_identity, org_id_var, request_id_var

TOKEN = secrets.token_hex(24)
ORG_ID = "00000000-0000-4000-8000-000000000001"
REQUEST_ID = "4bf92f3577b34da6a3ce929d0e0e4736"
IDENTITY = {"x-org-id": ORG_ID, "x-request-id": REQUEST_ID}
AUTH = {"authorization": f"Bearer {TOKEN}"}

GOLDEN = Path(__file__).resolve().parent / "golden"
JSON = {"content-type": "application/json"}

# The service's routes (all but the probe), each with a body it accepts.
ROUTES: list[tuple[str, dict[str, str], bytes]] = [
    (f"/{name}", JSON, (GOLDEN / f"analytics-{name}-request.json").read_bytes())
    for name in ("selection-parity", "pool-coverage", "demand-outlook")
]
# The routes write no log line of their own, so the first route's computation
# is wrapped to write one on the request's call chain.
LOG_MARKER = "analytics.identity_test_line"


@pytest.fixture(autouse=True)
def _logging_computation(monkeypatch: pytest.MonkeyPatch) -> None:
    original = main.selection_parity

    def logged(*args: Any, **kwargs: Any) -> Any:
        main.logger.info(LOG_MARKER)
        return original(*args, **kwargs)

    monkeypatch.setattr(main, "selection_parity", logged)


@pytest.fixture()
def client(monkeypatch: pytest.MonkeyPatch) -> TestClient:
    monkeypatch.setenv("SERVICE_TOKENS", TOKEN)
    return TestClient(app)


class _Lines(logging.Handler):
    """Collects formatted lines, as a deployed handler would write them."""

    def __init__(self) -> None:
        super().__init__()
        self.lines: list[str] = []

    def emit(self, record: logging.LogRecord) -> None:
        self.lines.append(self.format(record))


@pytest.fixture()
def log_lines() -> Iterator[list[str]]:
    root = logging.getLogger()
    handler = _Lines()
    previous_level = root.level
    root.addHandler(handler)
    root.setLevel(logging.INFO)
    install_log_identity(("",))
    try:
        yield handler.lines
    finally:
        root.removeHandler(handler)
        root.setLevel(previous_level)


def _post(
    client: TestClient, path: str, headers: dict[str, str], body: bytes, extra: dict[str, str]
) -> tuple[int, str]:
    res = client.post(path, content=body, headers={**headers, **AUTH, **extra})
    return res.status_code, res.text


def test_golden_headers_round_trip_through_the_generated_model() -> None:
    """The same fixture tools/contracts/validate-fixture.mjs checks against zod."""
    golden = json.loads((GOLDEN / "service-request-headers.json").read_text())
    parsed = ServiceRequestHeaders.model_validate(golden)
    assert parsed.model_dump(mode="json") == golden


def test_healthz_needs_no_identity(client: TestClient) -> None:
    res = client.get("/healthz")
    assert res.status_code == 200
    assert res.json() == {"ok": True}


@pytest.mark.parametrize(("path", "headers", "body"), ROUTES)
def test_valid_identity_is_accepted(
    client: TestClient, path: str, headers: dict[str, str], body: bytes
) -> None:
    status, _ = _post(client, path, headers, body, IDENTITY)
    assert status == 200


BAD_IDENTITIES: list[dict[str, str]] = [
    {},
    {"x-request-id": REQUEST_ID},
    {"x-org-id": ORG_ID},
    {"x-org-id": "", "x-request-id": REQUEST_ID},
    {"x-org-id": ORG_ID, "x-request-id": ""},
    {"x-org-id": "not-a-uuid", "x-request-id": REQUEST_ID},
    {"x-org-id": "acme", "x-request-id": REQUEST_ID},
    {"x-org-id": ORG_ID, "x-request-id": "a" * 129},
    {"x-org-id": ORG_ID, "x-request-id": "has space"},
    {"x-org-id": ORG_ID, "x-request-id": 'quote"d'},
    {"x-org-id": ORG_ID, "x-request-id": "k=v org_id=forged"},
]


@pytest.mark.parametrize(("path", "headers", "body"), ROUTES)
@pytest.mark.parametrize("identity", BAD_IDENTITIES)
def test_missing_or_malformed_identity_is_a_generic_400(
    client: TestClient,
    path: str,
    headers: dict[str, str],
    body: bytes,
    identity: dict[str, str],
) -> None:
    status, text = _post(client, path, headers, body, identity)
    assert status == 400
    assert text == '{"error":"bad request"}'


@pytest.mark.parametrize(("path", "headers", "body"), ROUTES)
def test_a_repeated_header_is_refused(
    client: TestClient, path: str, headers: dict[str, str], body: bytes
) -> None:
    res = client.post(
        path,
        content=body,
        headers=[
            *headers.items(),
            *AUTH.items(),
            ("x-org-id", ORG_ID),
            ("x-org-id", "00000000-0000-4000-8000-000000000002"),
            ("x-request-id", REQUEST_ID),
        ],
    )
    assert res.status_code == 400


def test_unknown_routes_also_need_identity(client: TestClient) -> None:
    assert client.post("/nope", headers=AUTH).status_code == 400
    assert client.post("/nope", headers={**AUTH, **IDENTITY}).status_code == 404


@pytest.mark.parametrize(("path", "headers", "body"), ROUTES)
def test_identity_is_checked_before_and_besides_the_token(
    client: TestClient, path: str, headers: dict[str, str], body: bytes
) -> None:
    # No token and no identity: refused at the identity check, nothing reaches the route.
    assert client.post(path, content=body, headers=headers).status_code == 400
    # A valid identity never stands in for the token.
    res = client.post(path, content=body, headers={**headers, **IDENTITY})
    assert res.status_code == 401


def test_the_rejection_never_echoes_a_value(client: TestClient) -> None:
    path, headers, body = ROUTES[0]
    status, text = _post(client, path, headers, body, {"x-org-id": "secret-marker-value"})
    assert status == 400
    assert "secret-marker-value" not in text
    assert "x-org-id" not in text


def test_every_log_line_of_a_request_carries_both_ids(
    client: TestClient, log_lines: list[str]
) -> None:
    path, headers, body = ROUTES[0]
    status, _ = _post(client, path, headers, body, IDENTITY)
    assert status == 200
    request_lines = [line for line in log_lines if LOG_MARKER in line]
    assert request_lines, log_lines
    for line in request_lines:
        assert line.endswith(f"org_id={ORG_ID} request_id={REQUEST_ID}")


def test_the_org_id_is_logged_in_canonical_form(client: TestClient, log_lines: list[str]) -> None:
    path, headers, body = ROUTES[0]
    status, _ = _post(client, path, headers, body, {**IDENTITY, "x-org-id": ORG_ID.upper()})
    assert status == 200
    assert any(
        LOG_MARKER in line and line.endswith(f"org_id={ORG_ID} request_id={REQUEST_ID}")
        for line in log_lines
    )


def test_ids_do_not_outlive_the_request(client: TestClient, log_lines: list[str]) -> None:
    path, headers, body = ROUTES[0]
    _post(client, path, headers, body, IDENTITY)
    assert org_id_var.get() == "-"
    assert request_id_var.get() == "-"
    logging.getLogger("ats.test").info("after the request")
    assert log_lines[-1].endswith("org_id=- request_id=-")


def test_named_logger_handlers_get_the_ids(log_lines: list[str]) -> None:
    """The uvicorn loggers keep their own handlers; install wraps those too."""
    named = logging.getLogger("ats.test.access")
    handler = _Lines()
    named.addHandler(handler)
    named.propagate = False
    try:
        install_log_identity(("ats.test.access",))
        org_token = org_id_var.set(ORG_ID)
        request_token = request_id_var.set(REQUEST_ID)
        try:
            named.warning('"POST /selection-parity HTTP/1.1" 200')
        finally:
            request_id_var.reset(request_token)
            org_id_var.reset(org_token)
        assert handler.lines == [
            f'"POST /selection-parity HTTP/1.1" 200 org_id={ORG_ID} request_id={REQUEST_ID}'
        ]
    finally:
        named.removeHandler(handler)
        named.propagate = True
