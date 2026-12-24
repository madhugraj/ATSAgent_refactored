from __future__ import annotations

from collections.abc import Callable, Iterator
from contextlib import AbstractContextManager, contextmanager

import httpx
import pytest
from fastapi.testclient import TestClient

from app import net
from app.main import app

TOKEN = "test-service-token-0123456789abcdef"
HEADERS = {
    "authorization": f"Bearer {TOKEN}",
    "x-org-id": "00000000-0000-4000-8000-000000000001",
    "x-request-id": "test-request",
}

Handler = Callable[[httpx.Request], httpx.Response]
Service = Callable[[Handler], AbstractContextManager[TestClient]]


@pytest.fixture()
def service(monkeypatch: pytest.MonkeyPatch) -> Service:
    """The running service, with ``handler`` in place of the internet."""
    monkeypatch.setenv("SERVICE_TOKENS", TOKEN)

    @contextmanager
    def start(handler: Handler) -> Iterator[TestClient]:
        with TestClient(app, headers=HEADERS, raise_server_exceptions=False) as client:
            app.state.client = net.new_client(httpx.MockTransport(handler))
            yield client

    return start
