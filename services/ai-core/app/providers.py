"""What each AI provider is sent, and how its replies are read. No network here.

Mirrors ``packages/ai/src/server/ai-gateway.server.ts``, which stays the
reference until it is retired: ``tests/test_gateway_parity.py`` checks every
request and result against recordings of that code.
"""

from __future__ import annotations

import re
from collections.abc import Iterable
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any, Protocol
from urllib.parse import quote

from app import js

OPENAI = "https://api.openai.com/v1"
ANTHROPIC = "https://api.anthropic.com/v1"
GOOGLE = "https://generativelanguage.googleapis.com/v1beta/models"

MAX_OUTPUT_TOKENS = 8192
#: Thinking shares the output budget on these models: room to think and answer.
GEMINI_AGENT_MAX_OUTPUT_TOKENS = 24_576
EMBED_DIMS = 768

_JSON_ONLY = "\nRespond with a single raw JSON object and nothing else."
_TRANSCRIBE = (
    "Transcribe this screening call verbatim. Label each speaker as Recruiter: or Candidate: "
    "when you can tell them apart. Return the transcript only."
)
_OLD_GEMINI = re.compile(r"^gemini-(1\.|2\.)")
_NOT_CHAT = re.compile(
    r"embed|tts|transcri|whisper|audio|realtime|image|dall-e|vision-preview|moderation|search"
    r"|computer-use|aqa|imagen|veo|lyria|robotics|live|native-audio|babbage|davinci|instruct",
    re.IGNORECASE,
)
_OPENAI_CHAT = re.compile(r"^(gpt-|o\d|chatgpt-)", re.IGNORECASE | re.ASCII)

Usage = dict[str, int]


class Config(Protocol):
    @property
    def provider(self) -> str: ...
    @property
    def model(self) -> str: ...
    @property
    def apiKey(self) -> str | None: ...
    @property
    def vertex(self) -> Any: ...


def _get(value: Any, *path: str | int) -> Any:
    """``value?.a?.[0]?.b``: None wherever the reply does not have that shape."""
    for key in path:
        if isinstance(key, int):
            value = value[key] if isinstance(value, list) and len(value) > key else None
        else:
            value = value.get(key) if isinstance(value, dict) else None
    return value


def _int(value: Any) -> int:
    return int(value) if js.is_number(value) else 0


# ----------------------------------------------------------------- addresses


def bearer(cfg: Config) -> dict[str, str]:
    return {"Authorization": f"Bearer {cfg.apiKey}"}


def anthropic_headers(key: str | None) -> dict[str, str]:
    return {"x-api-key": key or "", "anthropic-version": "2023-06-01"}


def google_target(cfg: Config, method: str) -> tuple[str, dict[str, str]]:
    """The Gemini URL and sign-in: the API key, or Vertex AI with an access token."""
    model = quote(cfg.model, safe="!~*'()")
    if cfg.vertex is None:
        return f"{GOOGLE}/{model}:{method}", {"x-goog-api-key": cfg.apiKey or ""}
    where = cfg.vertex.location
    host = "aiplatform.googleapis.com"
    if where != "global":
        host = f"{where}-{host}"
    project = quote(cfg.vertex.project, safe="!~*'()")
    return (
        f"https://{host}/v1/projects/{project}/locations/{where}"
        f"/publishers/google/models/{model}:{method}",
        {"Authorization": f"Bearer {cfg.vertex.accessToken}"},
    )


def _thinking(model: str, budget: int) -> dict[str, Any]:
    """Newer Gemini generations take a thinking level instead of a budget."""
    return {"thinkingBudget": budget} if _OLD_GEMINI.match(model) else {"thinkingLevel": "low"}


# ------------------------------------------------------------- JSON requests


def openai_json_body(cfg: Config, req: Any, *, search: bool) -> dict[str, Any]:
    if req.research:
        content: Any = req.prompt
    else:
        content = [{"type": "text", "text": req.prompt}]
        content += [
            {
                "type": "image_url",
                "image_url": {"url": f"data:{i.contentType};base64,{i.base64}"},
            }
            for i in req.images
        ]
        content += [
            {
                "type": "file",
                "file": {
                    "filename": d.fileName,
                    "file_data": f"data:{d.contentType};base64,{d.base64}",
                },
            }
            for d in req.docs
        ]
    body: dict[str, Any] = {
        "model": cfg.model,
        "stream": True,
        "response_format": {"type": "json_object"},
        # Without this the stream carries no usage frame at all.
        "stream_options": {"include_usage": True},
        "messages": [
            {"role": "system", "content": req.system},
            {"role": "user", "content": content},
        ],
    }
    if search:
        body["web_search_options"] = {}
    return body


def anthropic_json_body(cfg: Config, req: Any) -> dict[str, Any]:
    if req.research:
        content: Any = req.prompt
    else:
        content = [{"type": "text", "text": req.prompt}]
        content += [
            {
                "type": kind,
                "source": {"type": "base64", "media_type": a.contentType, "data": a.base64},
            }
            for kind, group in (("image", req.images), ("document", req.docs))
            for a in group
        ]
    body: dict[str, Any] = {
        "model": cfg.model,
        "stream": True,
        "max_tokens": MAX_OUTPUT_TOKENS,
        "system": req.system + _JSON_ONLY,
        "messages": [{"role": "user", "content": content}],
    }
    if req.research:
        # The basic variant is valid on every Anthropic model.
        body["tools"] = [{"type": "web_search_20250305", "name": "web_search", "max_uses": 8}]
    return body


def google_json_body(cfg: Config, req: Any) -> dict[str, Any]:
    parts: list[Any] = [{"text": req.prompt}]
    if not req.research:
        parts += [
            {"inlineData": {"mimeType": a.contentType, "data": a.base64}}
            for a in [*req.images, *req.docs]
        ]
    generation: dict[str, Any] = {
        "maxOutputTokens": MAX_OUTPUT_TOKENS,
        "thinkingConfig": _thinking(cfg.model, 0),
    }
    if not req.research:
        # Older Gemini generations reject this together with search.
        generation["responseMimeType"] = "application/json"
    body: dict[str, Any] = {
        "systemInstruction": {"parts": [{"text": req.system}]},
        "contents": [{"role": "user", "parts": parts}],
        "generationConfig": generation,
    }
    if req.research:
        body["tools"] = [{"google_search": {}}]
    return body


# --------------------------------------------------------------- JSON streams


@dataclass
class Stream:
    """What a provider's event stream added up to."""

    text: str = ""
    usage: Usage | None = None
    grounded: bool = False
    paused: bool = False
    _prompt: int | None = field(default=None, repr=False)
    _completion: int | None = field(default=None, repr=False)

    def openai(self, chunk: Any) -> None:
        delta = _get(chunk, "choices", 0, "delta", "content")
        if isinstance(delta, str):
            self.text += delta
        used = _get(chunk, "usage")
        if isinstance(used, dict):
            prompt, completion = (
                _int(used.get("prompt_tokens")),
                _int(used.get("completion_tokens")),
            )
            total = used.get("total_tokens")
            self.usage = usage(
                prompt, completion, _int(total) if js.is_number(total) else prompt + completion
            )

    def anthropic(self, chunk: Any) -> None:
        kind = _get(chunk, "type")
        if kind == "content_block_delta":
            text = _get(chunk, "delta", "text")
            if isinstance(text, str):
                self.text += text
        elif kind == "content_block_start":
            # Search results arrive whole; a failed search is an object, not a list.
            block = _get(chunk, "content_block")
            if _get(block, "type") == "web_search_tool_result" and isinstance(
                _get(block, "content"), list
            ):
                self.grounded = True
        elif kind == "message_start":
            tokens = _get(chunk, "message", "usage", "input_tokens")
            if js.is_number(tokens):
                self._prompt = int(tokens)
        elif kind == "message_delta":
            tokens = _get(chunk, "usage", "output_tokens")
            if js.is_number(tokens):
                self._completion = int(tokens)
            if _get(chunk, "delta", "stop_reason") == "pause_turn":
                self.paused = True
        if self._prompt is not None or self._completion is not None:
            prompt, completion = self._prompt or 0, self._completion or 0
            self.usage = usage(prompt, completion, prompt + completion)

    def google(self, chunk: Any) -> None:
        candidate = _get(chunk, "candidates", 0)
        for part in _get(candidate, "content", "parts") or []:
            text = _get(part, "text")
            if isinstance(text, str):
                self.text += text
        if _get(candidate, "groundingMetadata", "groundingChunks"):
            self.grounded = True
        used = _get(chunk, "usageMetadata")
        if isinstance(used, dict):
            # Totals are cumulative: the last frame wins. Thinking is billed output.
            prompt = _int(used.get("promptTokenCount"))
            total = used.get("totalTokenCount")
            if js.is_number(total):
                self.usage = usage(prompt, max(0, _int(total) - prompt), _int(total))
            else:
                out = _int(used.get("candidatesTokenCount")) + _int(used.get("thoughtsTokenCount"))
                self.usage = usage(prompt, out, prompt + out)


def usage(prompt: int, completion: int, total: int) -> Usage:
    return {"promptTokens": prompt, "completionTokens": completion, "totalTokens": total}


def read_events(provider: str, lines: Iterable[str]) -> Stream:
    """Add up the ``data:`` lines of an event stream; unreadable ones are skipped."""
    out = Stream()
    read = {"openai": out.openai, "anthropic": out.anthropic, "google": out.google}[provider]
    for line in lines:
        trimmed = js.trim(line)
        if not trimmed.startswith("data:"):
            continue
        try:
            chunk = js.parse(js.trim(trimmed[5:]))
        except ValueError:
            continue  # "[DONE]" and broken frames
        read(chunk)
    return out


def error_text(raw: str) -> str | None:
    """``error.message`` of a failed reply, when it has one."""
    try:
        found = _get(js.parse(raw), "error", "message")
    except ValueError:
        return None
    return found if isinstance(found, str) else None


def error_message(status: int, raw: str) -> str:
    """The provider's own message for a failed request."""
    message = error_text(raw)
    if message is None:
        try:
            plain = _get(js.parse(raw), "message")
        except ValueError:
            plain = None
        message = plain if isinstance(plain, str) else raw or f"AI request failed ({status})."
    if status == 402:
        message += " — check this organisation's provider billing and API-key quota."
    if status == 429:
        message += " — rate limited, retry shortly."
    return message


# --------------------------------------------------------------- agent steps


def _merge(turns: list[dict[str, Any]], role: str, key: str, block: Any) -> None:
    """Add a block, folding consecutive blocks of one role into a single turn."""
    if turns and turns[-1]["role"] == role:
        turns[-1][key].append(block)
    else:
        turns.append({"role": role, key: [block]})


def _args(call: Any) -> Any:
    return {} if call.args is None else call.args


def openai_agent_body(cfg: Config, req: Any) -> dict[str, Any]:
    out: list[Any] = [{"role": "system", "content": req.system}]
    for m in req.messages:
        if m.role == "user":
            out.append({"role": "user", "content": m.content})
        elif m.role == "assistant":
            turn: dict[str, Any] = {"role": "assistant", "content": m.content or None}
            if m.toolCalls:
                turn["tool_calls"] = [
                    {
                        "id": c.id,
                        "type": "function",
                        "function": {"name": c.name, "arguments": js.stringify(_args(c))},
                    }
                    for c in m.toolCalls
                ]
            out.append(turn)
        else:
            out.append(
                {
                    "role": "tool",
                    "tool_call_id": m.toolCallId,
                    "content": f"ERROR: {m.content}" if m.isError else m.content,
                }
            )
    body: dict[str, Any] = {"model": cfg.model, "messages": out}
    if req.maxOutputTokens:
        body["max_completion_tokens"] = req.maxOutputTokens
    if req.tools:
        body["tools"] = [
            {
                "type": "function",
                "function": {
                    "name": t.name,
                    "description": t.description,
                    "parameters": t.parameters,
                },
            }
            for t in req.tools
        ]
    return body


def anthropic_agent_body(cfg: Config, req: Any) -> dict[str, Any]:
    out: list[dict[str, Any]] = []
    for m in req.messages:
        if m.role == "user":
            _merge(out, "user", "content", {"type": "text", "text": m.content})
        elif m.role == "assistant":
            if m.content:
                _merge(out, "assistant", "content", {"type": "text", "text": m.content})
            for c in m.toolCalls or []:
                block = {"type": "tool_use", "id": c.id, "name": c.name, "input": _args(c)}
                _merge(out, "assistant", "content", block)
        else:
            result = {"type": "tool_result", "tool_use_id": m.toolCallId, "content": m.content}
            if m.isError:
                result["is_error"] = True
            _merge(out, "user", "content", result)
    body: dict[str, Any] = {
        "model": cfg.model,
        "max_tokens": req.maxOutputTokens or MAX_OUTPUT_TOKENS,
        "system": req.system,
        "messages": out,
    }
    if req.tools:
        body["tools"] = [
            {"name": t.name, "description": t.description, "input_schema": t.parameters}
            for t in req.tools
        ]
    return body


def google_agent_body(cfg: Config, req: Any) -> dict[str, Any]:
    out: list[dict[str, Any]] = []
    for m in req.messages:
        if m.role == "user":
            _merge(out, "user", "parts", {"text": m.content})
        elif m.role == "assistant":
            if m.content:
                _merge(out, "model", "parts", {"text": m.content})
            for c in m.toolCalls or []:
                part: dict[str, Any] = {
                    "functionCall": {"id": c.id, "name": c.name, "args": _args(c)}
                }
                if c.signature:
                    part["thoughtSignature"] = c.signature
                _merge(out, "model", "parts", part)
        else:
            reply = {"error": m.content} if m.isError else {"result": m.content}
            answer = {"id": m.toolCallId, "name": m.name, "response": reply}
            _merge(out, "user", "parts", {"functionResponse": answer})
    generation: dict[str, Any] = {
        "maxOutputTokens": req.maxOutputTokens or GEMINI_AGENT_MAX_OUTPUT_TOKENS
    }
    if req.thinking == "low":
        generation["thinkingConfig"] = _thinking(cfg.model, 512)
    body: dict[str, Any] = {
        "systemInstruction": {"parts": [{"text": req.system}]},
        "contents": out,
        "generationConfig": generation,
    }
    if req.tools:
        declared = [
            {"name": t.name, "description": t.description, "parametersJsonSchema": t.parameters}
            for t in req.tools
        ]
        body["tools"] = [{"functionDeclarations": declared}]
    return body


@dataclass
class Step:
    text: str
    tool_calls: list[dict[str, Any]]
    stop_reason: str
    usage: Usage | None


def _text(value: Any, default: str) -> str:
    """``String(value ?? default)`` for the ids and names providers send."""
    if value is None:
        return default
    return value if isinstance(value, str) else js.stringify(value)


def _call(index: int, call_id: Any, name: Any, args: Any, signature: Any = None) -> dict[str, Any]:
    return {
        "id": _text(call_id, f"call_{index}"),
        "name": _text(name, ""),
        "args": args,
        "signature": signature if isinstance(signature, str) else None,
    }


def _stop(calls: list[Any], reason: Any, ends: tuple[str, ...], cut_off: str) -> str:
    if calls:
        return "tool_use"
    if reason in ends:
        return "end"
    return "max_tokens" if reason == cut_off else "other"


def _agent_usage(prompt: Any, completion: Any, total: Any = None) -> Usage | None:
    if not js.is_number(prompt) and not js.is_number(completion):
        return None
    p, c = _int(prompt), _int(completion)
    return usage(p, c, _int(total) if js.is_number(total) else p + c)


def _list(value: Any) -> list[Any]:
    return value if isinstance(value, list) else []


def read_agent_step(provider: str, reply: Any) -> Step:
    if provider == "openai":
        choice = _get(reply, "choices", 0)
        message = _get(choice, "message")
        raw = [
            c
            for c in _list(_get(message, "tool_calls"))
            if _get(c, "type") == "function" or _get(c, "function")
        ]
        calls = [
            _call(
                i,
                _get(c, "id"),
                _get(c, "function", "name"),
                js.tool_args(_get(c, "function", "arguments")),
            )
            for i, c in enumerate(raw)
        ]
        content, used = _get(message, "content"), _get(reply, "usage")
        return Step(
            content if isinstance(content, str) else "",
            calls,
            _stop(calls, _get(choice, "finish_reason"), ("stop",), "length"),
            _agent_usage(
                _get(used, "prompt_tokens"),
                _get(used, "completion_tokens"),
                _get(used, "total_tokens"),
            ),
        )
    if provider == "anthropic":
        blocks = _list(_get(reply, "content"))
        found = [b for b in blocks if _get(b, "type") == "tool_use"]
        calls = [
            _call(
                i,
                _get(b, "id"),
                _get(b, "name"),
                {} if _get(b, "input") is None else _get(b, "input"),
            )
            for i, b in enumerate(found)
        ]
        texts = [_get(b, "text") for b in blocks if _get(b, "type") == "text"]
        return Step(
            "".join(t for t in texts if isinstance(t, str)),
            calls,
            _stop(calls, _get(reply, "stop_reason"), ("end_turn", "stop_sequence"), "max_tokens"),
            _agent_usage(
                _get(reply, "usage", "input_tokens"), _get(reply, "usage", "output_tokens")
            ),
        )
    candidate = _get(reply, "candidates", 0)
    parts = _list(_get(candidate, "content", "parts"))
    calls = []
    for part in (p for p in parts if _get(p, "functionCall")):
        call = _get(part, "functionCall")
        args = _get(call, "args")
        calls.append(
            _call(
                len(calls),
                _get(call, "id"),
                _get(call, "name"),
                {} if args is None else args,
                _get(part, "thoughtSignature"),
            )
        )
    text = "".join(
        p["text"] for p in parts if isinstance(_get(p, "text"), str) and not _get(p, "thought")
    )
    used = _get(reply, "usageMetadata")
    prompt, total = _get(used, "promptTokenCount"), _get(used, "totalTokenCount")
    if js.is_number(prompt) and js.is_number(total):
        completion = total - prompt
    else:
        completion = _int(_get(used, "candidatesTokenCount")) + _int(
            _get(used, "thoughtsTokenCount")
        )
    return Step(
        text,
        calls,
        _stop(calls, _get(candidate, "finishReason"), ("STOP",), "MAX_TOKENS"),
        _agent_usage(prompt, completion, total) if isinstance(used, dict) else None,
    )


# ------------------------------------------- embeddings, speech, model lists


def google_embed_body(cfg: Config, texts: list[str]) -> dict[str, Any]:
    named = {} if cfg.vertex is not None else {"model": f"models/{cfg.model}"}
    return {
        "requests": [
            {
                **named,
                "content": {"role": "user", "parts": [{"text": t}]},
                "taskType": "SEMANTIC_SIMILARITY",
                "outputDimensionality": EMBED_DIMS,
            }
            for t in texts
        ]
    }


def openai_embed_body(cfg: Config, texts: list[str]) -> dict[str, Any]:
    return {"model": cfg.model, "input": texts, "dimensions": EMBED_DIMS}


def read_vectors(reply: Any) -> tuple[list[list[float]], int]:
    """The vectors, and the prompt tokens the provider reported."""
    google, openai = _get(reply, "embeddings"), _get(reply, "data")
    if isinstance(google, list):
        found = [_get(e, "values") for e in google]
    else:
        found = [_get(d, "embedding") for d in _list(openai)]
    vectors = [v for v in found if isinstance(v, list) and all(js.is_number(n) for n in v)]
    tokens = _get(reply, "usage", "prompt_tokens")
    if tokens is None:
        tokens = _get(reply, "usageMetadata", "promptTokenCount")
    return vectors, _int(tokens)


def google_transcribe_body(cfg: Config, audio: str, content_type: str) -> dict[str, Any]:
    parts = [{"text": _TRANSCRIBE}, {"inlineData": {"mimeType": content_type, "data": audio}}]
    return {
        "contents": [{"role": "user", "parts": parts}],
        "generationConfig": {"thinkingConfig": _thinking(cfg.model, 0)},
    }


def read_transcript(provider: str, reply: Any) -> tuple[str, Usage | None]:
    if provider == "google":
        texts = [_get(p, "text") for p in _list(_get(reply, "candidates", 0, "content", "parts"))]
        text = js.trim("".join(t for t in texts if isinstance(t, str)))
        used = _get(reply, "usageMetadata")
        if not isinstance(used, dict):
            return text, None
        prompt = _int(used.get("promptTokenCount"))
        total = used.get("totalTokenCount")
        total = prompt if total is None else _int(total)
        return text, usage(prompt, max(0, total - prompt), total)
    text = _get(reply, "text")
    used = _get(reply, "usage")
    return (
        js.trim(text) if isinstance(text, str) else "",
        # The gateway reads this under the wrong names and logs zero; see README.
        _agent_usage(
            _get(used, "input_tokens"), _get(used, "output_tokens"), _get(used, "total_tokens")
        ),
    )


def models_request(provider: str, key: str) -> tuple[str, dict[str, str]]:
    if provider == "anthropic":
        return f"{ANTHROPIC}/models?limit=100", anthropic_headers(key)
    if provider == "openai":
        return f"{OPENAI}/models", {"Authorization": f"Bearer {key}"}
    return f"{GOOGLE}?pageSize=1000", {"x-goog-api-key": key}


def _model(model_id: str, label: Any, created: str | None) -> dict[str, Any]:
    named = label if isinstance(label, str) and label else model_id
    return {"id": model_id, "label": named, "created": created}


def read_models(provider: str, reply: Any) -> tuple[list[dict[str, Any]], str | None]:
    """The chat models a key can use, and its newest embedding model."""
    if provider != "google":
        listed = [m for m in _list(_get(reply, "data")) if isinstance(_get(m, "id"), str)]
        if provider == "anthropic":
            dated = [(m, _get(m, "created_at")) for m in listed]
            return [
                _model(m["id"], _get(m, "display_name"), at if isinstance(at, str) else None)
                for m, at in dated
            ], None
        models = []
        for m in listed:
            if not _OPENAI_CHAT.match(m["id"]) or _NOT_CHAT.search(m["id"]):
                continue
            at = _int(_get(m, "created"))
            created = (
                datetime.fromtimestamp(at, UTC).strftime("%Y-%m-%dT%H:%M:%S.000Z") if at else None
            )
            models.append(_model(m["id"], None, created))
        return models, "text-embedding-3-small"
    models, embedding = [], []
    for m in _list(_get(reply, "models")):
        name, methods = _get(m, "name"), _list(_get(m, "supportedGenerationMethods"))
        if not isinstance(name, str):
            continue
        short = name.removeprefix("models/")
        if (
            name.startswith("models/gemini")
            and "generateContent" in methods
            and not _NOT_CHAT.search(name)
        ):
            models.append(_model(short, _get(m, "displayName"), None))
        if short.startswith("gemini-embedding") and any(
            isinstance(x, str) and "embedcontent" in x.lower() for x in methods
        ):
            embedding.append(short)
    return models, max(embedding, default=None)
