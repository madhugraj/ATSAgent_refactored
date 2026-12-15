"""Contract and golden parity for the analytics-ml wire (Phase 9 rule 5, Gate 9).

The golden requests and responses under ``tests/golden`` are shared with the
TypeScript side: ``tools/contracts/validate-fixture.mjs`` checks them against
the zod schemas, and ``scripts/analytics-shadow.test.ts`` checks that the TS
computations produce the golden responses from the golden requests. Here the
same fixtures pass the generated Pydantic models, and the service, called over
HTTP in-process, returns the same numbers.
"""

from __future__ import annotations

import json
import math
import shutil
import subprocess
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from pydantic import BaseModel

from app.contracts_gen.analytics_shadow_contract import (
    AnalyticsDemandOutlookRequest,
    AnalyticsDemandOutlookResponse,
    AnalyticsPoolCoverageRequest,
    AnalyticsPoolCoverageResponse,
    AnalyticsSelectionParityRequest,
    AnalyticsSelectionParityResponse,
)
from app.main import app

REPO_ROOT = Path(__file__).resolve().parents[3]
GOLDEN = Path(__file__).resolve().parent / "golden"
TOKEN = "test-token-not-a-secret"
# Every call but /healthz names its org and request (plan §9 rule 3); the
# refusals are in test_request_identity.py.
IDENTITY = json.loads((GOLDEN / "service-request-headers.json").read_text())

CASES: list[tuple[str, str, type[BaseModel], type[BaseModel]]] = [
    (
        "selection-parity",
        "analytics-selection-parity",
        AnalyticsSelectionParityRequest,
        AnalyticsSelectionParityResponse,
    ),
    (
        "pool-coverage",
        "analytics-pool-coverage",
        AnalyticsPoolCoverageRequest,
        AnalyticsPoolCoverageResponse,
    ),
    (
        "demand-outlook",
        "analytics-demand-outlook",
        AnalyticsDemandOutlookRequest,
        AnalyticsDemandOutlookResponse,
    ),
]


def _golden(name: str) -> Any:
    return json.loads((GOLDEN / f"{name}.json").read_text())


def _close(a: Any, b: Any) -> bool:
    """Deep equality, floats compared to 1e-12 (JSON drops the int/float distinction)."""
    if isinstance(a, dict) and isinstance(b, dict):
        return a.keys() == b.keys() and all(_close(a[k], b[k]) for k in a)
    if isinstance(a, list) and isinstance(b, list):
        return len(a) == len(b) and all(_close(x, y) for x, y in zip(a, b, strict=True))
    if isinstance(a, (int, float)) and isinstance(b, (int, float)) and not isinstance(a, bool):
        return math.isclose(a, b, rel_tol=0, abs_tol=1e-12)
    return bool(a == b)


@pytest.mark.parametrize(("path", "stem", "req", "res"), CASES)
def test_golden_fixtures_pass_the_generated_models(
    path: str, stem: str, req: type[BaseModel], res: type[BaseModel]
) -> None:
    req.model_validate(_golden(f"{stem}-request"))
    res.model_validate(_golden(f"{stem}-response"))


@pytest.mark.parametrize(("path", "stem", "req", "res"), CASES)
def test_service_returns_the_golden_numbers(
    monkeypatch: pytest.MonkeyPatch,
    path: str,
    stem: str,
    req: type[BaseModel],
    res: type[BaseModel],
) -> None:
    monkeypatch.setenv("SERVICE_TOKENS", TOKEN)
    client = TestClient(app)
    out = client.post(
        f"/{path}",
        json=_golden(f"{stem}-request"),
        headers={"authorization": f"Bearer {TOKEN}", **IDENTITY},
    )
    assert out.status_code == 200
    body = out.json()
    res.model_validate(body)
    assert _close(body, _golden(f"{stem}-response"))


def test_requests_outside_the_contract_are_refused_without_echo(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("SERVICE_TOKENS", TOKEN)
    client = TestClient(app)
    out = client.post(
        "/pool-coverage",
        json={"orgId": "not-a-uuid", "pool": [{"skills": ["secret-skill"]}]},
        headers={"authorization": f"Bearer {TOKEN}", **IDENTITY},
    )
    assert out.status_code == 422
    assert "secret-skill" not in out.text


@pytest.mark.skipif(shutil.which("bun") is None, reason="bun not installed")
def test_zod_side_accepts_the_same_fixtures() -> None:
    result = subprocess.run(
        ["bun", "tools/contracts/validate-fixture.mjs"],
        cwd=REPO_ROOT,
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, result.stdout + result.stderr
