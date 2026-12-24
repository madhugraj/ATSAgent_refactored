"""ATSAgent ai-core service: the AI gateway's provider calls, in Python.

The gateway (packages/ai) is the only caller. It keeps the keys at rest, spend
caps, consent, the usage ledger, training capture, failover and the checks on
what a model returns. This service sends one call to one provider and reads the
reply. It is the one Python service that receives a customer's AI key, under
the exception in apps/web/AGENTS.md: in memory for that call only, never stored
and never logged.
"""

from __future__ import annotations

import logging
import os
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager
from typing import Any

import httpx
from fastapi import Depends, FastAPI, Request, Response
from pydantic import BaseModel, ValidationError

from app import calls, js, net
from app.auth import require_service_token
from app.contracts_gen.providers_contract import (
    AiCoreAgentRequest,
    AiCoreEmbedRequest,
    AiCoreJsonRequest,
    AiCoreModelsRequest,
    AiCoreTranscribeRequest,
)
from app.request_identity import RequestIdentityMiddleware, install_log_identity

SERVICE_NAME = os.environ.get("SERVICE_NAME", "ai-core")
#: Recordings and scanned documents arrive as base64 in the request.
MAX_REQUEST_BYTES = 64 * 1024 * 1024

logger = logging.getLogger(f"ats.service.{SERVICE_NAME}")
logging.basicConfig(level=logging.INFO)
# These log request addresses, and headers when set to debug: the key is a header.
for _name in ("httpx", "httpcore", "hpack"):
    logging.getLogger(_name).setLevel(logging.WARNING)

type Call[T] = Callable[[httpx.AsyncClient, T], Awaitable[calls.Result]]


@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncIterator[None]:
    app.state.client = net.new_client()
    try:
        yield
    finally:
        await app.state.client.aclose()


app = FastAPI(
    title="atsiq-ai-core-service",
    docs_url=None,
    redoc_url=None,
    openapi_url=None,
    lifespan=lifespan,
)
app.add_middleware(RequestIdentityMiddleware)
install_log_identity()


def _answer(content: Any, status: int = 200) -> Response:
    # ASCII only: a model's reply may hold characters UTF-8 cannot carry.
    body = js.stringify(content, ascii_only=True)
    return Response(body, status_code=status, media_type="application/json")


async def _body(request: Request) -> bytes | None:
    raw = bytearray()
    async for chunk in request.stream():
        raw += chunk
        if len(raw) > MAX_REQUEST_BYTES:
            return None
    return bytes(raw)


def _has_credential(payload: BaseModel) -> bool:
    config = getattr(payload, "config", None)
    if config is None:
        return True
    return bool(config.apiKey) or (config.provider == "google" and config.vertex is not None)


async def _run[T: BaseModel](request: Request, model: type[T], call: Call[T]) -> Response:
    """Check, call, answer. No error here repeats what was sent: it holds the key."""
    raw = await _body(request)
    if raw is None:
        return _answer({"error": "request too large"}, 413)
    try:
        payload = model.model_validate(js.well_formed(js.parse(raw.decode("utf-8"))))
    except (ValidationError, ValueError, RecursionError):
        logger.warning("ai_core.bad_request path=%s", request.url.path)
        return _answer({"error": "bad request"}, 422)
    if not _has_credential(payload):
        return _answer({"error": "bad request"}, 422)
    try:
        result = await call(request.app.state.client, payload)
    except Exception as e:  # noqa: BLE001 — the type only; the text could quote the request
        logger.error("ai_core.failed path=%s kind=%s", request.url.path, type(e).__name__)
        return _answer({"error": "internal error"}, 500)
    rows = result.get("attempts", [])
    logger.info(
        "ai_core.done path=%s ok=%s status=%s attempts=%d ms=%d",
        request.url.path,
        result["ok"],
        result.get("status", "-"),
        len(rows),
        rows[-1]["durationMs"] if rows else 0,
    )
    return _answer(result)


@app.get("/healthz")
async def healthz() -> dict[str, bool]:
    return {"ok": True}


_AUTH = [Depends(require_service_token)]


@app.post("/v1/json", dependencies=_AUTH)
async def json_route(request: Request) -> Response:
    return await _run(request, AiCoreJsonRequest, calls.generate_json)


@app.post("/v1/agent-step", dependencies=_AUTH)
async def agent_step_route(request: Request) -> Response:
    return await _run(request, AiCoreAgentRequest, calls.agent_step)


@app.post("/v1/embed", dependencies=_AUTH)
async def embed_route(request: Request) -> Response:
    return await _run(request, AiCoreEmbedRequest, calls.embed)


@app.post("/v1/transcribe", dependencies=_AUTH)
async def transcribe_route(request: Request) -> Response:
    return await _run(request, AiCoreTranscribeRequest, calls.transcribe)


@app.post("/v1/models", dependencies=_AUTH)
async def models_route(request: Request) -> Response:
    return await _run(request, AiCoreModelsRequest, calls.list_models)
