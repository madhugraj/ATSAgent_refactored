"""GENERATED — do not edit; run bun tools/contracts/generate.mjs.

Source: apps/web/src/lib/analytics-shadow.contract.ts
Schemas: AnalyticsSelectionParityRequest, AnalyticsSelectionParityResponse, AnalyticsPoolCoverageRequest, AnalyticsPoolCoverageResponse, AnalyticsDemandOutlookRequest, AnalyticsDemandOutlookResponse
"""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Literal

from pydantic import BaseModel


class AnalyticsSelectionParityRequestPairsItem(BaseModel):
    source: str
    stage: str


class AnalyticsSelectionParityRequest(BaseModel):
    orgId: uuid.UUID
    pairs: list[AnalyticsSelectionParityRequestPairsItem]


class AnalyticsSelectionParityResponseRowsItem(BaseModel):
    source: str
    advanced: int
    total: int
    rate: float
    parity: float


class AnalyticsSelectionParityResponseBreachesItem(BaseModel):
    source: str
    advanced: int
    total: int
    rate: float
    parity: float


class AnalyticsSelectionParityResponse(BaseModel):
    rows: list[AnalyticsSelectionParityResponseRowsItem]
    breaches: list[AnalyticsSelectionParityResponseBreachesItem]


class AnalyticsPoolCoverageRequestDemandsItem(BaseModel):
    key: str
    kind: Literal["requisition", "role"]
    label: str
    skills: list[str]
    demand: int


class AnalyticsPoolCoverageRequestPoolItem(BaseModel):
    skills: list[str]
    isInternal: bool
    seenAt: datetime


class AnalyticsPoolCoverageRequest(BaseModel):
    orgId: uuid.UUID
    now: datetime
    demands: list[AnalyticsPoolCoverageRequestDemandsItem]
    pool: list[AnalyticsPoolCoverageRequestPoolItem]


class AnalyticsPoolCoverageResponseRowsItem(BaseModel):
    key: str
    kind: Literal["requisition", "role"]
    label: str
    demand: int
    strong: int
    partial: int
    internal: int
    freshShare: float
    ratio: float
    status: Literal["green", "amber", "red"]
    missingSkills: list[str]


class AnalyticsPoolCoverageResponseSummaryTopSkillGapsItem(BaseModel):
    skill: str
    roles: int


class AnalyticsPoolCoverageResponseSummary(BaseModel):
    green: int
    amber: int
    red: int
    topSkillGaps: list[AnalyticsPoolCoverageResponseSummaryTopSkillGapsItem]


class AnalyticsPoolCoverageResponse(BaseModel):
    rows: list[AnalyticsPoolCoverageResponseRowsItem]
    summary: AnalyticsPoolCoverageResponseSummary


class AnalyticsDemandOutlookRequestRequisitionsItem(BaseModel):
    role: str
    createdAt: datetime
    openings: int


class AnalyticsDemandOutlookRequestMarketItem(BaseModel):
    role: str
    outlook: Literal["rising", "steady", "falling"]
    reason: str


class AnalyticsDemandOutlookRequestEmergingItem(BaseModel):
    name: str
    status: Literal["signal", "emerging", "established"]


class AnalyticsDemandOutlookRequestCoverageItem(BaseModel):
    label: str
    status: Literal["green", "amber", "red"]


class AnalyticsDemandOutlookRequest(BaseModel):
    orgId: uuid.UUID
    now: datetime
    requisitions: list[AnalyticsDemandOutlookRequestRequisitionsItem]
    market: list[AnalyticsDemandOutlookRequestMarketItem]
    emerging: list[AnalyticsDemandOutlookRequestEmergingItem]
    coverage: list[AnalyticsDemandOutlookRequestCoverageItem]
    marketGrounded: bool
    limit: int


class AnalyticsDemandOutlookResponseRowsItemInternal(BaseModel):
    role: str
    quarters: list[int]
    recent: int
    prior: int
    growth: float


class AnalyticsDemandOutlookResponseRowsItemMarket(BaseModel):
    role: str
    outlook: Literal["rising", "steady", "falling"]
    reason: str


class AnalyticsDemandOutlookResponseRowsItem(BaseModel):
    role: str
    score: float
    internal: AnalyticsDemandOutlookResponseRowsItemInternal | None
    market: AnalyticsDemandOutlookResponseRowsItemMarket | None
    emerging: Literal["signal", "emerging", "established"] | None
    coverage: Literal["green", "amber", "red"] | None
    confidence: Literal["high", "medium", "low"]
    evidence: list[str]


class AnalyticsDemandOutlookResponseTrendsItem(BaseModel):
    role: str
    quarters: list[int]
    recent: int
    prior: int
    growth: float


class AnalyticsDemandOutlookResponse(BaseModel):
    generatedAt: str
    historyQuarters: int
    thinHistory: bool
    marketGrounded: bool
    marketAvailable: bool
    rows: list[AnalyticsDemandOutlookResponseRowsItem]
    trends: list[AnalyticsDemandOutlookResponseTrendsItem]
