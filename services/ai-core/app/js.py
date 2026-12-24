"""The JavaScript behaviours the TypeScript gateway relies on, reproduced exactly.

The gateway builds requests with ``JSON.stringify`` and reads replies with
``JSON.parse``, ``trim`` and ``slice``. Python's versions differ in small ways
that would change what a provider receives or how a reply is read, so this
module is used instead of ``json`` and ``str.strip``.
"""

from __future__ import annotations

import json
import math
import re
from typing import Any

#: What JS ``trim`` and regex ``\s`` treat as white space (Python's sets differ).
WS = "\t\n\x0b\x0c\r \xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
_TRIM = re.compile(rf"\A[{WS}]+|[{WS}]+\Z")
_LONE_SURROGATE = re.compile("[\ud800-\udfff]")

INVALID_TOOL_ARGS = "__invalid_json__"


def trim(text: str) -> str:
    return _TRIM.sub("", text)


def cut(text: str, units: int) -> str:
    """``text.slice(0, units)``: JS counts UTF-16 units, not characters."""
    raw = text.encode("utf-16-le", "surrogatepass")
    return raw[: units * 2].decode("utf-16-le", "surrogatepass")


def is_number(value: object) -> bool:
    """``typeof value === "number"`` for parsed JSON (a Python bool is an int)."""
    return isinstance(value, int | float) and not isinstance(value, bool)


def _reject(_name: str) -> Any:
    raise ValueError("not JSON")  # NaN and Infinity: Python accepts them, JS does not


def parse(text: str) -> Any:
    """``JSON.parse``. Raises ValueError, also for nesting too deep to read."""
    try:
        return json.loads(text, parse_constant=_reject)
    except RecursionError:
        raise ValueError("nested too deeply") from None


def well_formed(value: Any) -> Any:
    """Replace broken surrogate halves, left by cutting text in JS, with U+FFFD.

    They cannot be sent as UTF-8, and providers refuse or replace them anyway.
    """
    if isinstance(value, str):
        return _LONE_SURROGATE.sub("\ufffd", value)
    if isinstance(value, list):
        return [well_formed(v) for v in value]
    if isinstance(value, dict):
        return {well_formed(k): well_formed(v) for k, v in value.items()}
    return value


def _number(value: int | float) -> str:
    if isinstance(value, int) and abs(value) <= 2**53:
        return str(value)
    try:
        number = float(value)
    except OverflowError:
        return "null"
    if not math.isfinite(number):
        return "null"
    if number == 0:
        return "0"
    sign = "-" if number < 0 else ""
    mantissa, _, exponent = f"{abs(number)!r}".partition("e")
    whole, _, fraction = mantissa.partition(".")
    digits = whole + fraction
    point = len(whole) + int(exponent or 0)
    stripped = digits.lstrip("0")
    point -= len(digits) - len(stripped)
    digits = stripped.rstrip("0")
    if len(digits) <= point <= 21:
        return sign + digits + "0" * (point - len(digits))
    if 0 < point <= 21:
        return f"{sign}{digits[:point]}.{digits[point:]}"
    if -6 < point <= 0:
        return f"{sign}0.{'0' * -point}{digits}"
    power = point - 1
    tail = f".{digits[1:]}" if len(digits) > 1 else ""
    return f"{sign}{digits[0]}{tail}e{'+' if power > 0 else '-'}{abs(power)}"


def stringify(value: Any, *, ascii_only: bool = False) -> str:
    """``JSON.stringify(value)``, character for character."""
    if value is None:
        return "null"
    if value is True:
        return "true"
    if value is False:
        return "false"
    if isinstance(value, str):
        return json.dumps(value, ensure_ascii=ascii_only)
    if isinstance(value, int | float):
        return _number(value)
    if isinstance(value, list):
        return "[" + ",".join(stringify(v, ascii_only=ascii_only) for v in value) + "]"
    if isinstance(value, dict):
        members = (
            f"{json.dumps(k, ensure_ascii=ascii_only)}:{stringify(v, ascii_only=ascii_only)}"
            for k, v in value.items()
        )
        return "{" + ",".join(members) + "}"
    raise TypeError("not a JSON value")


def tool_args(raw: Any) -> Any:
    """The gateway's ``parseToolArgs``: bad JSON is marked, never guessed at."""
    if not isinstance(raw, str):
        return {} if raw is None else raw
    if not trim(raw):
        return {}
    try:
        return parse(raw)
    except ValueError:
        return {INVALID_TOOL_ARGS: cut(raw, 2000)}


def parse_jsonish(text: str) -> Any:
    """The gateway's ``parseJsonish``: the model's JSON, or None when there is none."""
    cleaned = trim(text)
    cleaned = re.sub(rf"\A```json[{WS}]*", "", cleaned, flags=re.IGNORECASE)
    cleaned = re.sub(rf"\A```[{WS}]*", "", cleaned)
    cleaned = trim(re.sub(r"```\Z", "", cleaned))
    try:
        return parse(cleaned)
    except ValueError:
        start, end = cleaned.find("{"), cleaned.rfind("}")
        if start < 0 or end <= start:
            return None
        try:
            return parse(cleaned[start : end + 1])
        except ValueError:
            return None


def falsy(value: Any) -> bool:
    """``!value`` for parsed JSON: an empty object or list counts as an answer."""
    return value is None or value is False or value == "" or (is_number(value) and value == 0)
