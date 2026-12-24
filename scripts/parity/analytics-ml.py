"""Python half of the analytics-ml parity check (scripts/parity/analytics-ml.ts).

Reads the requests the TS side built, posts each one to the real service
in-process through FastAPI's TestClient (no network, no listening port) with
the service token and request-identity headers, and writes the responses
back. Prints nothing about the data.

    uv run --project services/analytics-ml python scripts/parity/analytics-ml.py IN OUT
"""

from __future__ import annotations

import json
import logging
import os
import sys
from pathlib import Path

SERVICE = Path(__file__).resolve().parents[2] / "services" / "analytics-ml"
sys.path.insert(0, str(SERVICE))

TOKEN = "parity-local-token"
os.environ["SERVICE_TOKENS"] = TOKEN

from fastapi.testclient import TestClient  # noqa: E402

from app.main import app  # noqa: E402

HEADERS = json.loads((SERVICE / "tests" / "golden" / "service-request-headers.json").read_text())


def main(src: str, dst: str) -> None:
    suites: dict[str, list[dict[str, object]]] = json.loads(Path(src).read_text())
    out: dict[str, list[dict[str, object]]] = {}
    logging.disable(logging.CRITICAL)  # request logs carry nothing we print
    with TestClient(app, raise_server_exceptions=False) as client:
        for name, requests in suites.items():
            rows = []
            for i, body in enumerate(requests):
                res = client.post(
                    f"/{name}",
                    json=body,
                    headers={
                        **HEADERS,
                        "x-request-id": f"parity-{name}-{i}",
                        "authorization": f"Bearer {TOKEN}",
                    },
                )
                body = res.json() if res.status_code == 200 else {}
                rows.append({"status": res.status_code, "body": body})
            out[name] = rows
    Path(dst).write_text(json.dumps(out))


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
