"""GENERATED — do not edit; run bun tools/contracts/generate.mjs.

Source: apps/web/src/lib/agent-reasoning.contract.ts
Schemas: AgentPrepareRequest, AgentPrepareReply, AgentNextRequest, AgentNextReply
"""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, Field


class AgentPrepareRequestMessagesItem(BaseModel):
    role: Literal["user", "assistant", "tool"]
    content: str


class AgentPrepareRequest(BaseModel):
    agent: str = Field(min_length=1, max_length=64)
    version: str = Field(min_length=1, max_length=32)
    rules: str
    context: str | None
    messages: list[AgentPrepareRequestMessagesItem]


class AgentPrepareReplyShortenedItem(BaseModel):
    index: int = Field(ge=0)
    content: str


class AgentPrepareReply(BaseModel):
    system: str
    thinking: Literal["low"] | None
    shortened: list[AgentPrepareReplyShortenedItem]


class AgentNextRequest(BaseModel):
    agent: str = Field(min_length=1, max_length=64)
    version: str = Field(min_length=1, max_length=32)
    stopReason: Literal["tool_use", "end", "max_tokens", "other"]
    nudged: bool


class AgentNextReply(BaseModel):
    move: Literal["nudge", "finish", "give_up"]
    message: str | None
