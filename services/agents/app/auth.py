"""Service-token authentication, the same mechanism as the other services.

Only the agent runtime (apps/web/src/server/agents) may call this service. Its
token is the ``agents`` row of the TS ``service_tokens`` store and arrives here through the
``SERVICE_TOKENS`` env var (comma-separated, so a rotation can overlap old and
new). An empty list fails closed: nothing is accepted.
"""

from __future__ import annotations

import hmac
import os

from fastapi import HTTPException, Request

_UNAUTHORIZED = HTTPException(status_code=401, detail="Unauthorized")


def service_tokens() -> list[str]:
    """The configured token list. Empty means fail closed."""
    raw = os.environ.get("SERVICE_TOKENS", "")
    return [token.strip() for token in raw.split(",") if token.strip()]


def bearer_token(request: Request) -> str | None:
    header = request.headers.get("authorization", "")
    if not header.lower().startswith("bearer "):
        return None
    given = header[len("bearer ") :].strip()
    return given or None


async def require_service_token(request: Request) -> None:
    """FastAPI dependency: constant-time match against every configured token.

    The failure response is generic — it must not distinguish a missing token
    from a wrong one.
    """
    given = bearer_token(request)
    if given is None:
        raise _UNAUTHORIZED
    given_bytes = given.encode("utf-8")
    matched = False
    for expected in service_tokens():
        matched |= hmac.compare_digest(given_bytes, expected.encode("utf-8"))
    if not matched:
        raise _UNAUTHORIZED
