"""Python text and number handling matches JavaScript, checked by running both."""

from __future__ import annotations

import json
import random
import shutil
import struct
import subprocess

import pytest

from app import js


@pytest.mark.skipif(shutil.which("bun") is None, reason="bun not installed")
def test_numbers_and_text_are_written_as_javascript_writes_them() -> None:
    rng = random.Random(7)
    numbers: list[float] = [0.0, -0.0, 5e-324, 1.7976931348623157e308, 1e21, 1e-7, 2.0**53]
    while len(numbers) < 20_000:
        value = struct.unpack("<d", rng.randbytes(8))[0]
        if value == value and abs(value) != float("inf"):
            numbers.append(value)
        numbers.append(round(rng.uniform(-1e6, 1e6), rng.randrange(8)))
        numbers.append(rng.randrange(1, 1000) * 10.0 ** rng.randrange(-12, 26))
    texts = ["".join(chr(rng.randrange(0xD800)) for _ in range(12)) for _ in range(500)]
    texts += [w + "x" + w for w in "\x1c\x1d\x1e\x1f\x85\xa0\u180e\u200b\u2028\ufeff \t\v\f"]
    script = (
        "const [n, t] = JSON.parse(await Bun.stdin.text());"
        "console.log(JSON.stringify([n.map(String), t.map((x) => JSON.stringify(x)),"
        " t.map((x) => x.trim()), t.map((x) => x.slice(0, 5))]));"
    )
    given = json.dumps([[repr(n) for n in numbers], texts])
    ran = subprocess.run(
        ["bun", "-e", script.replace("n.map(String)", "n.map((x) => JSON.stringify(Number(x)))")],
        input=given,
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=60,
        check=True,
    )
    written, quoted, trimmed, cut = json.loads(ran.stdout)
    assert [js.stringify(n) for n in numbers] == written
    assert [js.stringify(t) for t in texts] == quoted
    assert [js.trim(t) for t in texts] == trimmed
    assert [js.cut(t, 5) for t in texts] == cut


def test_cutting_counts_utf16_units() -> None:
    assert js.cut("a👩b", 3) == "a👩"
    assert js.stringify(js.cut("a👩b", 2), ascii_only=True) == '"a\\ud83d"'


def test_broken_halves_are_replaced_and_whole_characters_kept() -> None:
    assert js.well_formed({"k\ud83d": ["👩", "x\udc00"]}) == {"k\ufffd": ["👩", "x\ufffd"]}


def test_numbers_too_large_for_javascript() -> None:
    assert js.stringify([10**400, float("inf"), 2**63]) == "[null,null,9223372036854776000]"


def test_deep_nesting_is_a_bad_answer_not_a_crash() -> None:
    assert js.parse_jsonish("[" * 200_000) is None
