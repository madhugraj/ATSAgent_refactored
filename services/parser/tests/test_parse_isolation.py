"""9c B.7 and B.8: a timed-out parse is really stopped, concurrent parses are
capped with a 503, and a malformed content-length is a 400.

The slow extractor runs in the real child process (the same path production
uses); it writes marker files under tmp_path so the parent can see whether the
child kept working after the 504.
"""

from __future__ import annotations

import os
import secrets
import threading
import time
from collections.abc import Iterator
from pathlib import Path

import _slow_extractors
import pytest
from starlette.testclient import TestClient

import app.main as main_module
from app.extraction import extract_text
from app.main import app

TOKEN = secrets.token_hex(24)
HEADERS = {
    "authorization": f"Bearer {TOKEN}",
    "x-file-name": "cv.txt",
    "content-type": "application/octet-stream",
    # Request identity (9c B.6, PR #168): ignored here, required once that lands.
    "x-org-id": "00000000-0000-4000-8000-000000000001",
    "x-request-id": "parse-isolation-test",
}


@pytest.fixture()
def client(monkeypatch: pytest.MonkeyPatch) -> Iterator[TestClient]:
    monkeypatch.setenv("SERVICE_TOKENS", TOKEN)
    yield TestClient(app)
    assert main_module._in_flight.in_flight == 0, "a concurrency slot leaked"


def _pid_alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    return True


def _wait_for(path: Path, seconds: float) -> bool:
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if path.exists() and path.read_text():
            return True
        time.sleep(0.02)
    return False


def test_timeout_stops_the_child(
    client: TestClient, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    # The limit leaves the child ample time to start (spawn takes ~0.1-0.3 s)
    # and is well short of the extractor's sleep.
    limit_s = 1.0
    monkeypatch.setattr(main_module, "EXTRACTOR", _slow_extractors.slow_then_mark)
    monkeypatch.setattr(main_module, "PARSE_LIMIT_MS", int(limit_s * 1000))

    began = time.monotonic()
    res = client.post("/parse", content=str(tmp_path).encode(), headers=HEADERS)

    assert res.status_code == 504
    assert res.json() == {"error": "parse timed out"}
    # The child did start, and by the time the 504 is sent it is gone (reaped).
    pid = int((tmp_path / "started").read_text())
    assert not _pid_alive(pid)
    # Wait past the latest moment the work could have finished: it never does.
    finish_by = began + limit_s + _slow_extractors.SLOW_SECONDS + 0.3
    time.sleep(max(0.0, finish_by - time.monotonic()))
    assert not (tmp_path / "finished").exists()


def test_slow_extractor_finishes_within_the_limit(
    client: TestClient, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Control for the test above: given time, the same extractor does finish."""
    monkeypatch.setattr(main_module, "EXTRACTOR", _slow_extractors.slow_then_mark)
    monkeypatch.setattr(main_module, "PARSE_LIMIT_MS", 10_000)

    res = client.post("/parse", content=str(tmp_path).encode(), headers=HEADERS)

    assert res.status_code == 200
    assert res.json() == {"text": "slow done"}
    assert (tmp_path / "finished").read_text() == "done"


def test_over_the_cap_is_503_and_the_slot_comes_back(
    client: TestClient, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setattr(main_module, "EXTRACTOR", _slow_extractors.slow_then_mark)
    monkeypatch.setattr(main_module, "PARSE_LIMIT_MS", 10_000)
    monkeypatch.setattr(main_module, "PARSE_MAX_CONCURRENT", 1)

    first: dict[str, int] = {}

    def hold_the_slot() -> None:
        first["status"] = client.post(
            "/parse", content=str(tmp_path).encode(), headers=HEADERS
        ).status_code

    holder = threading.Thread(target=hold_the_slot)
    holder.start()
    try:
        assert _wait_for(tmp_path / "started", 5.0), "the first parse never started"
        busy = client.post("/parse", content=b"second", headers=HEADERS)
        assert busy.status_code == 503
        assert busy.json() == {"error": "busy"}
    finally:
        holder.join(10.0)

    assert first["status"] == 200
    monkeypatch.setattr(main_module, "EXTRACTOR", extract_text)
    again = client.post("/parse", content=b"third", headers=HEADERS)
    assert again.status_code == 200
    assert again.json() == {"text": "third"}


def test_child_crash_is_422(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(main_module, "EXTRACTOR", _slow_extractors.crash)
    res = client.post("/parse", content=b"anything", headers=HEADERS)
    assert res.status_code == 422
    assert res.json() == {"error": "could not parse"}


@pytest.mark.parametrize("value", ["abc", "-1", "12abc", "1.5", " 5", "+5", "1_000", ""])
def test_malformed_content_length_is_400(client: TestClient, value: str) -> None:
    res = client.post(
        "/parse",
        content=b"plain CV text",
        headers={**HEADERS, "content-length": value},
    )
    assert res.status_code == 400
    assert res.json() == {"error": "bad request"}


def test_content_length_with_too_many_digits_is_400_not_500(client: TestClient) -> None:
    res = client.post(
        "/parse",
        content=b"plain CV text",
        headers={**HEADERS, "content-length": "9" * 5000},
    )
    assert res.status_code == 400
    assert res.json() == {"error": "bad request"}
