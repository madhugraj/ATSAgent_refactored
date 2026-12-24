"""JavaScript semantics the TS computations rely on (Phase 9c parity).

The end-to-end check against the real TS output is scripts/parity/analytics-ml.ts;
these pin the pieces that made it differ before the fix.
"""

from __future__ import annotations

import math
from datetime import UTC, datetime, timedelta, timezone

from app.analytics import (
    compute_coverage,
    js_round,
    locale_key,
    quarters_ago,
    rank_outlook,
    round_to,
)


def test_js_round_halves_go_up_and_edges_are_exact() -> None:
    assert js_round(2.5) == 3
    assert js_round(-2.5) == -2
    assert js_round(-87.5) == -87
    # floor(x + 0.5) would give 1 here
    assert js_round(0.49999999999999994) == 0
    assert round_to(1 / 8, 2) == 0.13
    assert round_to(0.25, 1) == 0.3
    assert math.isnan(js_round(math.nan))


def test_locale_key_matches_icu_root_order() -> None:
    # Measured with String.prototype.localeCompare in Node and Bun.
    expected = ["a", "A", "a b", "a-b", "a1", "a10", "a2", "ab", "aB", "Ab", "AB", "ab ", "b"]
    assert sorted(reversed(expected), key=locale_key) == expected


def test_quarters_are_counted_in_utc() -> None:
    now = datetime(2026, 4, 1, 2, 0, tzinfo=UTC)
    # 31 March 20:30 UTC is already 1 April in UTC+05:30; TS counts UTC months.
    ist = timezone(timedelta(hours=5, minutes=30))
    late = datetime(2026, 3, 31, 20, 30, tzinfo=UTC).astimezone(ist)
    assert quarters_ago(late, now) == 0
    assert quarters_ago(datetime(2025, 12, 31, 23, 0, tzinfo=UTC), now) == 1


def test_blank_skills_count_everyone_as_partial_like_ts() -> None:
    now = datetime(2026, 12, 1, tzinfo=UTC)
    pool = [{"skills": ["Go"], "isInternal": False, "seenAt": now}] * 3
    demand = {"key": "k", "kind": "role", "label": "L", "skills": ["  "], "demand": 1}
    rows = compute_coverage([demand], pool, now)
    assert (rows[0]["strong"], rows[0]["partial"], rows[0]["missingSkills"]) == (0, 3, [])


def test_a_later_trend_names_a_shared_role_key() -> None:
    trends = [
        {"role": "Data Engineer", "quarters": [0] * 8, "recent": 1, "prior": 0, "growth": 1.0},
        {"role": "data-engineer", "quarters": [0] * 8, "recent": 2, "prior": 0, "growth": 2.0},
    ]
    rows = rank_outlook(trends, [], [], [], 8, True)
    assert [r["role"] for r in rows] == ["data-engineer"]
    # the first trend with the key still supplies the numbers, as TS find() does
    assert rows[0]["internal"]["recent"] == 1
