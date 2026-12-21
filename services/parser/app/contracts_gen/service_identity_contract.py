"""GENERATED — do not edit; run bun tools/contracts/generate.mjs.

Source: apps/web/src/lib/service-identity.contract.ts
Schemas: ServiceRequestHeaders
"""

from __future__ import annotations

import uuid

from pydantic import BaseModel, ConfigDict, Field


class ServiceRequestHeaders(BaseModel):
    model_config = ConfigDict(populate_by_name=True, serialize_by_alias=True)

    x_org_id: uuid.UUID = Field(alias="x-org-id")
    x_request_id: str = Field(alias="x-request-id", pattern=r"^[A-Za-z0-9._:-]{1,128}$")
