"""Request identity (refactor plan §9 rule 3): every request names its org and request.

Every endpoint except the ``/healthz`` probe (the only path the Kubernetes
probes and the image HEALTHCHECK call) requires two headers, checked against
the zod-generated ``ServiceRequestHeaders`` contract
(apps/web/src/lib/service-identity.contract.ts):

- ``x-org-id``: a UUID, like every organisation id in the app;
- ``x-request-id``: 1–128 characters from ``A-Z a-z 0-9 . _ : -``.

A header that is missing, sent twice or malformed gets a generic 400
``{"error": "bad request"}`` that names neither header nor echoes a value. The
check runs before the route, so it also runs before the service-token check:
a call without both headers is refused whatever its token.

While a request runs, both ids sit in context variables, and every log record
created on its call chain (``asyncio.to_thread`` copies the context) carries
them; ``install_log_identity`` makes every handler print them at the end of
the line as ``org_id=<uuid> request_id=<id>`` (``-`` outside a request). The
charset rule above keeps a logged id from breaking or forging a log line.

This module is the same in parser, matching-ml, analytics-ml and ai-core.
"""

from __future__ import annotations

import logging
from contextvars import ContextVar
from typing import Any

from pydantic import ValidationError
from starlette.datastructures import Headers
from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Receive, Scope, Send

from app.contracts_gen.service_identity_contract import ServiceRequestHeaders

ORG_ID_HEADER = "x-org-id"
REQUEST_ID_HEADER = "x-request-id"

#: Probe paths that answer without identity headers. Only what the Helm chart's
#: readiness/liveness probes and the Dockerfile HEALTHCHECK call.
EXEMPT_PATHS = frozenset({"/healthz"})

_NONE = "-"
org_id_var: ContextVar[str] = ContextVar("ats_org_id", default=_NONE)
request_id_var: ContextVar[str] = ContextVar("ats_request_id", default=_NONE)

_logger = logging.getLogger("ats.service.request_identity")


def parse_identity(headers: Headers) -> tuple[str, str] | None:
    """The (org id, request id) of a request, or None when either is invalid."""
    orgs = headers.getlist(ORG_ID_HEADER)
    requests = headers.getlist(REQUEST_ID_HEADER)
    if len(orgs) != 1 or len(requests) != 1:
        return None
    try:
        parsed = ServiceRequestHeaders.model_validate(
            {ORG_ID_HEADER: orgs[0], REQUEST_ID_HEADER: requests[0]}
        )
    except ValidationError:
        return None
    # The canonical UUID form, never the raw header text.
    return str(parsed.x_org_id), parsed.x_request_id


class RequestIdentityMiddleware:
    """ASGI middleware: refuse calls without valid ids, bind them for logging."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http" or scope["path"] in EXEMPT_PATHS:
            await self.app(scope, receive, send)
            return
        identity = parse_identity(Headers(scope=scope))
        if identity is None:
            _logger.warning("service.request_identity_rejected")
            response = JSONResponse({"error": "bad request"}, status_code=400)
            await response(scope, receive, send)
            return
        org_token = org_id_var.set(identity[0])
        request_token = request_id_var.set(identity[1])
        try:
            await self.app(scope, receive, send)
        finally:
            request_id_var.reset(request_token)
            org_id_var.reset(org_token)


class _IdentityFormatter(logging.Formatter):
    """Wraps a handler's formatter: its line, then the record's two ids."""

    def __init__(self, inner: logging.Formatter) -> None:
        super().__init__()
        self.inner = inner

    def format(self, record: logging.LogRecord) -> str:
        line = self.inner.format(record)
        org_id = getattr(record, "ats_org_id", _NONE)
        request_id = getattr(record, "ats_request_id", _NONE)
        return f"{line} org_id={org_id} request_id={request_id}"


_installed = False


def install_log_identity(
    logger_names: tuple[str, ...] = ("", "uvicorn", "uvicorn.error", "uvicorn.access"),
) -> None:
    """Stamp every log record with the request's ids and print them on every line.

    The record factory stamps the ids when a record is created (on the
    request's call chain); the handlers of the root and uvicorn loggers
    (already configured when uvicorn imports the app) get a formatter that
    appends them. Idempotent.
    """
    global _installed
    if not _installed:
        previous = logging.getLogRecordFactory()

        def factory(*args: Any, **kwargs: Any) -> logging.LogRecord:
            record = previous(*args, **kwargs)
            record.ats_org_id = org_id_var.get()
            record.ats_request_id = request_id_var.get()
            return record

        logging.setLogRecordFactory(factory)
        _installed = True
    for name in logger_names:
        for handler in logging.getLogger(name).handlers:
            if not isinstance(handler.formatter, _IdentityFormatter):
                handler.setFormatter(_IdentityFormatter(handler.formatter or logging.Formatter()))
