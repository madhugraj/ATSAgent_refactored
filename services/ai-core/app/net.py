"""The only place this service talks to the network.

Rules that keep a customer's key safe:

- only the AI providers' own addresses can be reached, and redirects are not
  followed, so a key cannot be sent anywhere else;
- no library error text is returned or logged: it can quote a header, and the
  headers hold the key;
- cookies are never kept, so nothing carries over between organisations;
- a request is sent once. Nothing here retries, because a provider may already
  have done, and billed, the work.
"""

from __future__ import annotations

import asyncio
import codecs
import re
from collections.abc import Mapping
from dataclasses import dataclass
from http.cookiejar import CookieJar, DefaultCookiePolicy
from typing import Any

import httpx

from app import js

_HOSTS = re.compile(
    r"api\.openai\.com|api\.anthropic\.com|generativelanguage\.googleapis\.com"
    r"|(?:[a-z0-9][a-z0-9-]*-)?aiplatform\.googleapis\.com"
)
MAX_REPLY_BYTES = 64 * 1024 * 1024

TIMED_OUT = "The operation was aborted due to timeout"
UNREACHABLE = "fetch failed"


class Unreachable(Exception):
    """No usable reply. The text is one of our own fixed messages, never a library's."""


@dataclass
class Reply:
    status: int
    #: The body as text; "" when it broke off.
    text: str
    #: False when the reply started but did not arrive whole.
    complete: bool = True
    #: Why it is incomplete, in our own words.
    problem: str | None = None

    @property
    def ok(self) -> bool:
        return 200 <= self.status < 300


def allowed(url: str) -> bool:
    parsed = httpx.URL(url)
    return (
        parsed.scheme == "https"
        and parsed.port is None
        and not parsed.userinfo
        and _HOSTS.fullmatch(parsed.host) is not None
    )


def new_client(transport: httpx.AsyncBaseTransport | None = None) -> httpx.AsyncClient:
    return httpx.AsyncClient(
        transport=transport,
        follow_redirects=False,
        # Ignore proxy and .netrc settings from the environment.
        trust_env=False,
        cookies=CookieJar(policy=DefaultCookiePolicy(allowed_domains=[])),
        headers={"user-agent": "ats-ai-core"},
        timeout=None,  # noqa: S113 — every call runs under one overall deadline below
        limits=httpx.Limits(max_connections=200, max_keepalive_connections=40),
    )


async def send(
    client: httpx.AsyncClient,
    method: str,
    url: str,
    headers: Mapping[str, str],
    *,
    timeout_ms: int,
    body: Any = None,
    form: tuple[dict[str, str], dict[str, tuple[str, bytes, str]]] | None = None,
) -> Reply:
    """One request, one reply, one deadline covering both."""
    if not allowed(url):
        raise Unreachable(UNREACHABLE)
    raw = bytearray()
    status = 0
    problem: str | None = None
    try:
        async with asyncio.timeout(timeout_ms / 1000):
            if form is not None:
                request = client.build_request(
                    method, url, headers=headers, data=form[0], files=form[1]
                )
            elif body is not None:
                request = client.build_request(
                    method,
                    url,
                    headers={"Content-Type": "application/json", **headers},
                    content=js.stringify(body).encode("utf-8"),
                )
            else:
                request = client.build_request(method, url, headers=headers)
            response = await client.send(request, stream=True)
            status = response.status_code
            try:
                async for chunk in response.aiter_bytes():
                    raw += chunk
                    if len(raw) > MAX_REPLY_BYTES:
                        problem = "the reply was too large"
                        break
            finally:
                await response.aclose()
    except TimeoutError:
        problem = TIMED_OUT
    except (httpx.HTTPError, httpx.InvalidURL, httpx.StreamError, ValueError, OSError):
        problem = UNREACHABLE
    if problem and not status:
        raise Unreachable(problem)
    text = codecs.decode(bytes(raw), "utf-8", "replace").removeprefix("\ufeff")
    return Reply(status, text, complete=problem is None, problem=problem)
