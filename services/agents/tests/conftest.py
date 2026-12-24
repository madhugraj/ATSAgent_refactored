from __future__ import annotations

from collections.abc import Iterator

import pytest
from fastapi.testclient import TestClient

from app.main import app

TOKEN = "test-service-token-0123456789abcdef"
HEADERS = {
    "authorization": f"Bearer {TOKEN}",
    "x-org-id": "00000000-0000-4000-8000-000000000001",
    "x-request-id": "test-request",
}


@pytest.fixture()
def client(monkeypatch: pytest.MonkeyPatch) -> Iterator[TestClient]:
    monkeypatch.setenv("SERVICE_TOKENS", TOKEN)
    with TestClient(app, headers=HEADERS, raise_server_exceptions=False) as c:
        yield c
