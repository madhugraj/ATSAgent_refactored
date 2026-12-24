"""The five gateway calls. Each returns the reply the contract describes.

``attempts`` has one entry per provider request, successful or not, in order:
the gateway writes one usage-ledger row for each.
"""

from __future__ import annotations

import base64
import binascii
import time
from typing import Any

import httpx

from app import js, net, providers
from app.contracts_gen.providers_contract import (
    AiCoreAgentRequest,
    AiCoreEmbedRequest,
    AiCoreJsonRequest,
    AiCoreModelsRequest,
    AiCoreTranscribeRequest,
)

UNPARSED = "AI returned a response that could not be parsed."
EMBED_BATCH = 100
MODEL_LIST_TIMEOUT_MS = 15_000

Result = dict[str, Any]


class Attempts:
    """The usage record of one call."""

    def __init__(self) -> None:
        self.rows: list[dict[str, Any]] = []
        self.started = time.monotonic()

    def add(
        self,
        *,
        usage: providers.Usage | None = None,
        message: str | None = None,
        attempt: int = 1,
        grounded: bool | None = None,
    ) -> None:
        self.rows.append(
            {
                "status": "ok" if message is None else "error",
                "attempt": attempt,
                "durationMs": round((time.monotonic() - self.started) * 1000),
                "usage": usage,
                "grounded": grounded,
                "message": message,
            }
        )


def _json_request(req: AiCoreJsonRequest, *, search: bool) -> tuple[str, dict[str, str], Any]:
    cfg = req.config
    if cfg.provider == "google":
        url, headers = providers.google_target(cfg, "streamGenerateContent?alt=sse")
        return url, headers, providers.google_json_body(cfg, req)
    if cfg.provider == "anthropic":
        headers = providers.anthropic_headers(cfg.apiKey)
        body = providers.anthropic_json_body(cfg, req)
        return f"{providers.ANTHROPIC}/messages", headers, body
    body = providers.openai_json_body(cfg, req, search=search)
    return f"{providers.OPENAI}/chat/completions", providers.bearer(cfg), body


async def generate_json(client: httpx.AsyncClient, req: AiCoreJsonRequest) -> Result:
    log, provider = Attempts(), req.config.provider
    attempt = 1

    def done(
        message: str | None,
        status: int = 502,
        *,
        usage: providers.Usage | None = None,
        data: Any = None,
        grounded: bool | None = None,
    ) -> Result:
        log.add(usage=usage, message=message, attempt=attempt, grounded=grounded)
        return {
            "ok": message is None,
            "status": status,
            "message": message,
            "attempts": log.rows,
            "data": data,
            "grounded": grounded,
        }

    # Only OpenAI takes search as an option that a model may refuse.
    search = req.research
    while True:
        url, headers, body = _json_request(req, search=search)
        try:
            reply = await net.send(
                client, "POST", url, headers, body=body, timeout_ms=req.timeoutMs
            )
        except net.Unreachable as e:
            return done(f"AI request failed: {e}")
        if provider == "openai" and req.research and search and reply.status == 400:
            log.add(
                message="Model rejected web_search_options — retrying without live search.",
                attempt=1,
            )
            search, attempt = False, 2
            continue
        break

    if not reply.ok:
        return done(providers.error_message(reply.status, reply.text), reply.status)
    # A last line without its line break is an unfinished frame: the gateway drops it too.
    stream = providers.read_events(provider, reply.text.split("\n")[:-1])
    if not reply.complete:
        return done(f"AI request failed: {reply.problem}", usage=stream.usage)
    if req.research and stream.paused:
        return done("The research turn was paused mid-flight — try again.", usage=stream.usage)
    data = js.parse_jsonish(stream.text)
    if js.falsy(data):
        return done(UNPARSED, usage=stream.usage)
    grounded = None
    if req.research:
        grounded = search if provider == "openai" else stream.grounded
    return done(None, 200, usage=stream.usage, data=data, grounded=grounded)


async def agent_step(client: httpx.AsyncClient, req: AiCoreAgentRequest) -> Result:
    log, cfg = Attempts(), req.config

    def done(message: str | None, status: int, step: providers.Step | None = None) -> Result:
        log.add(usage=step.usage if step else None, message=message)
        return {
            "ok": step is not None,
            "status": status,
            "message": message,
            "attempts": log.rows,
            "text": step.text if step else "",
            "toolCalls": step.tool_calls if step else [],
            "stopReason": step.stop_reason if step else None,
        }

    if cfg.provider == "google":
        url, headers = providers.google_target(cfg, "generateContent")
        body = providers.google_agent_body(cfg, req)
    elif cfg.provider == "anthropic":
        url, headers = f"{providers.ANTHROPIC}/messages", providers.anthropic_headers(cfg.apiKey)
        body = providers.anthropic_agent_body(cfg, req)
    else:
        url, headers = f"{providers.OPENAI}/chat/completions", providers.bearer(cfg)
        body = providers.openai_agent_body(cfg, req)
    try:
        reply = await net.send(client, "POST", url, headers, body=body, timeout_ms=req.timeoutMs)
    except net.Unreachable as e:
        return done(f"AI request failed: {e}", 502)
    if not reply.ok:
        return done(providers.error_message(reply.status, reply.text), reply.status)
    if not reply.complete:
        return done(UNPARSED, 502)
    try:
        parsed = js.parse(reply.text)
    except ValueError:
        return done(UNPARSED, 502)
    return done(None, 200, providers.read_agent_step(cfg.provider, parsed))


async def embed(client: httpx.AsyncClient, req: AiCoreEmbedRequest) -> Result:
    log, cfg = Attempts(), req.config
    vectors: list[list[float]] = []

    def done(message: str | None, status: int) -> Result:
        return {
            "ok": message is None,
            "status": status,
            "message": message,
            "attempts": log.rows,
            "vectors": vectors if message is None else [],
        }

    if cfg.provider == "anthropic":
        return done("This provider has no embedding model.", 400)
    for start in range(0, len(req.texts), EMBED_BATCH):
        batch = req.texts[start : start + EMBED_BATCH]
        log.started = time.monotonic()
        if cfg.provider == "google":
            url, headers = providers.google_target(cfg, "batchEmbedContents")
            body = providers.google_embed_body(cfg, batch)
        else:
            url, headers = f"{providers.OPENAI}/embeddings", providers.bearer(cfg)
            body = providers.openai_embed_body(cfg, batch)
        try:
            reply = await net.send(
                client, "POST", url, headers, body=body, timeout_ms=req.timeoutMs
            )
        except net.Unreachable as e:
            log.add(message=str(e))
            return done(str(e), 502)
        if not reply.ok:
            message = f"Embedding request failed ({reply.status})"
            log.add(message=message)
            return done(message, reply.status)
        try:
            found, tokens = providers.read_vectors(js.parse(reply.text))
        except ValueError:
            log.add(message=UNPARSED)
            return done(UNPARSED, 502)
        problem = None if len(found) == len(batch) else "Embedding count mismatch"
        log.add(usage=providers.usage(tokens, 0, tokens), message=problem)
        if problem:
            return done(problem, 502)
        vectors += found
    return done(None, 200)


async def transcribe(client: httpx.AsyncClient, req: AiCoreTranscribeRequest) -> Result:
    log, cfg = Attempts(), req.config

    def done(
        message: str | None, usage: providers.Usage | None = None, transcript: str = ""
    ) -> Result:
        log.add(usage=usage, message=message)
        return {
            "ok": message is None,
            "status": 200 if message is None else 502,
            "message": message,
            "attempts": log.rows,
            "transcript": transcript,
        }

    try:
        if cfg.provider == "google":
            url, headers = providers.google_target(cfg, "generateContent")
            body = providers.google_transcribe_body(cfg, req.audioBase64, req.contentType)
            reply = await net.send(
                client, "POST", url, headers, body=body, timeout_ms=req.timeoutMs
            )
        else:
            audio = base64.b64decode(req.audioBase64, validate=True)
            reply = await net.send(
                client,
                "POST",
                f"{providers.OPENAI}/audio/transcriptions",
                providers.bearer(cfg),
                form=({"model": cfg.model}, {"file": (req.filename, audio, req.contentType)}),
                timeout_ms=req.timeoutMs,
            )
    except net.Unreachable as e:
        return done(f"Transcription failed: {e}")
    except binascii.Error:
        return done("Transcription failed: the recording could not be read")
    if not reply.ok:
        if cfg.provider == "google":
            detail = js.cut(reply.text, 300)
        else:
            detail = js.cut(reply.text, 400) or f"Transcription failed ({reply.status})."
            named = providers.error_text(reply.text)
            if named:
                detail = js.cut(named, 300)
        return done(f"Transcription failed ({reply.status}): {detail}")
    try:
        transcript, usage = providers.read_transcript(cfg.provider, js.parse(reply.text))
    except ValueError:
        return done(f"Transcription failed: {reply.problem or UNPARSED}")
    if not transcript:
        return done("The recording produced no transcript.", usage)
    return done(None, usage, transcript)


async def list_models(client: httpx.AsyncClient, req: AiCoreModelsRequest) -> Result:
    url, headers = providers.models_request(req.provider, req.apiKey)
    try:
        reply = await net.send(client, "GET", url, headers, timeout_ms=MODEL_LIST_TIMEOUT_MS)
        if reply.ok:
            models, embedding = providers.read_models(req.provider, js.parse(reply.text))
            return {"ok": True, "models": models, "embeddingModel": embedding}
    except (net.Unreachable, ValueError):
        pass
    return {"ok": False, "models": [], "embeddingModel": None}
