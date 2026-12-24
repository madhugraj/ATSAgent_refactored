"""The Python half of the matching-ml parity check (scripts/parity/matching-ml.ts runs it).

Reads one request payload per line on stdin, posts each to the real FastAPI app
in-process (TestClient: no network, no listening port) and writes one
{"status", "body"} line per request to stdout, which the parent reads through a
pipe. Nothing is logged and nothing is written to disk.
"""

from __future__ import annotations

import json
import logging
import os
import sys
import uuid

TOKEN = uuid.uuid4().hex
os.environ["SERVICE_TOKENS"] = TOKEN
logging.disable(logging.CRITICAL)

from fastapi.testclient import TestClient  # noqa: E402 — the token and logging are set first

from app.main import app  # noqa: E402


def main() -> None:
    client = TestClient(app, raise_server_exceptions=False)
    for line in sys.stdin:
        if not line.strip():
            continue
        response = client.post(
            "/score",
            content=line.encode("utf-8"),
            headers={
                "authorization": f"Bearer {TOKEN}",
                "content-type": "application/json",
                "x-org-id": str(json.loads(line)["orgId"]),
                "x-request-id": uuid.uuid4().hex,
            },
        )
        body = response.json() if response.status_code == 200 else None
        sys.stdout.write(json.dumps({"status": response.status_code, "body": body}) + "\n")


main()
