"""ATSAgent parser service — Phase 9b shadow of the TS parser worker.

Wire parity with src/server/parser/worker.ts (the service this shadows):

- ``GET /healthz`` → ``{ ok: true }``, no auth.
- ``POST /parse`` — body is the raw document bytes
  (``application/octet-stream``), file name in ``x-file-name``
  (URL-encoded, truncated to 300 chars by the client), auth is
  ``Authorization: Bearer <parser service token>``. Responses: 200 ``{ text }``; 401 generic; 413
  ``{ error: "too large" }`` over 15,000,000 bytes; 504
  ``{ error: "parse timed out" }`` past ``PARSE_LIMIT_MS``; 422
  ``{ error: "could not parse" }`` for anything else. Service-side additions
  (9c B.7, B.8): 400 ``{ error: "bad request" }`` for a malformed
  ``content-length``; 503 ``{ error: "busy" }`` when ``PARSE_MAX_CONCURRENT``
  parses are already running.

Each parse runs in a child process (``app.isolation``) that is stopped at
``PARSE_LIMIT_MS``, so a 504 means the work has really ended.

Stateless by construction (plan rule 7): document bytes live only inside the
request handler and its child process — no temp files, no database, no
outbound calls.
"""

from __future__ import annotations

import asyncio
import logging
import os
import re
import time
from urllib.parse import unquote

from fastapi import Depends, FastAPI, Request
from fastapi.responses import JSONResponse

from app.auth import require_service_token
from app.extraction import extract_text
from app.isolation import Extractor, InFlightLimit, ParseTimeout, run_extraction
from app.request_identity import RequestIdentityMiddleware, install_log_identity

SERVICE_NAME = os.environ.get("SERVICE_NAME", "parser")
PARSE_LIMIT_MS = int(os.environ.get("PARSE_LIMIT_MS", "30000"))
# Parses allowed to run at once; each is one spawned child process (about one CPU
# while busy). Above the cap /parse answers 503 instead of queueing.
PARSE_MAX_CONCURRENT = max(1, int(os.environ.get("PARSE_MAX_CONCURRENT", "4")))
MAX_BYTES = 15_000_000

# The function each child runs. Module level so tests can swap in a slow one;
# whatever is set here must be importable by name (it is pickled by reference).
EXTRACTOR: Extractor = extract_text

_CONTENT_LENGTH = re.compile(r"[0-9]+")
_in_flight = InFlightLimit()

logger = logging.getLogger(f"ats.service.{SERVICE_NAME}")
logging.basicConfig(level=logging.INFO)

app = FastAPI(title="atsiq-parser-service", docs_url=None, redoc_url=None, openapi_url=None)
# x-org-id / x-request-id on every call but /healthz, and in every log line (plan §9 rule 3).
app.add_middleware(RequestIdentityMiddleware)
install_log_identity()


@app.get("/healthz")
async def healthz() -> dict[str, bool]:
    return {"ok": True}


@app.post("/parse", dependencies=[Depends(require_service_token)])
async def parse(request: Request) -> JSONResponse:
    declared = request.headers.get("content-length")
    if declared is not None:
        if not _CONTENT_LENGTH.fullmatch(declared):
            return JSONResponse({"error": "bad request"}, status_code=400)
        try:
            declared_bytes = int(declared)
        except ValueError:  # more digits than int() accepts
            return JSONResponse({"error": "bad request"}, status_code=400)
        if declared_bytes > MAX_BYTES:
            return JSONResponse({"error": "too large"}, status_code=413)
    if not _in_flight.try_acquire(PARSE_MAX_CONCURRENT):
        logger.warning("parser.shadow_parse_busy", extra={"cap": PARSE_MAX_CONCURRENT})
        return JSONResponse({"error": "busy"}, status_code=503)
    # The slot is released by whoever holds it last: here if no child is started,
    # otherwise by the worker thread once the child has finished or been stopped
    # (so a cancelled request cannot free a slot while its child still runs).
    handed_off = False
    try:
        filename = unquote(request.headers.get("x-file-name", "document")[:300] or "document")
        content = await request.body()
        if len(content) > MAX_BYTES:
            return JSONResponse({"error": "too large"}, status_code=413)
        started = time.perf_counter()
        handed_off = True
        try:
            text = await asyncio.to_thread(
                _extract_then_release, EXTRACTOR, filename, content, PARSE_LIMIT_MS / 1000
            )
        except ParseTimeout:
            logger.warning("parser.shadow_parse_timeout", extra={"filename_len": len(filename)})
            return JSONResponse({"error": "parse timed out"}, status_code=504)
        except Exception:  # noqa: BLE001 — generic 422, the error message never leaves
            logger.warning("parser.shadow_parse_failed", extra={"filename_len": len(filename)})
            return JSONResponse({"error": "could not parse"}, status_code=422)
        logger.info(
            "parser.shadow_parsed",
            extra={"ms": round((time.perf_counter() - started) * 1000), "chars": len(text)},
        )
        return JSONResponse({"text": text})
    finally:
        if not handed_off:
            _in_flight.release()


def _extract_then_release(
    extractor: Extractor, filename: str, content: bytes, timeout_s: float
) -> str:
    """Worker-thread body: run the child, then free the concurrency slot."""
    try:
        return run_extraction(extractor, filename, content, timeout_s)
    finally:
        _in_flight.release()
