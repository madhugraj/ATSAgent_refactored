"""GENERATED — do not edit; run bun tools/contracts/generate.mjs.

Source: packages/ai/src/server/providers.contract.ts
Schemas: AiCoreJsonRequest, AiCoreJsonReply, AiCoreAgentRequest, AiCoreAgentReply, AiCoreEmbedRequest, AiCoreEmbedReply, AiCoreTranscribeRequest, AiCoreTranscribeReply, AiCoreModelsRequest, AiCoreModelsReply
"""

from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, Field


class AiCoreJsonRequestConfigVertex(BaseModel):
    project: str = Field(pattern=r"^[a-z0-9][a-z0-9.:-]{0,98}$")
    location: str = Field(pattern=r"^[a-z0-9][a-z0-9-]{0,39}$")
    accessToken: str = Field(min_length=1, max_length=8192)


class AiCoreJsonRequestConfig(BaseModel):
    provider: Literal["openai", "anthropic", "google"]
    model: str = Field(min_length=1, max_length=200)
    apiKey: str | None
    vertex: AiCoreJsonRequestConfigVertex | None


class AiCoreJsonRequestImagesItem(BaseModel):
    base64: str
    contentType: Literal["image/png", "image/jpeg", "image/webp"]


class AiCoreJsonRequestDocsItem(BaseModel):
    base64: str
    contentType: Literal["application/pdf"]
    fileName: str


class AiCoreJsonRequest(BaseModel):
    config: AiCoreJsonRequestConfig
    system: str
    prompt: str
    images: list[AiCoreJsonRequestImagesItem]
    docs: list[AiCoreJsonRequestDocsItem]
    research: bool
    timeoutMs: int = Field(ge=1, le=600000)


class AiCoreJsonReplyAttemptsItemUsage(BaseModel):
    promptTokens: int
    completionTokens: int
    totalTokens: int


class AiCoreJsonReplyAttemptsItem(BaseModel):
    status: Literal["ok", "error"]
    attempt: int
    durationMs: int
    usage: AiCoreJsonReplyAttemptsItemUsage | None
    grounded: bool | None
    message: str | None


class AiCoreJsonReply(BaseModel):
    ok: bool
    status: int
    message: str | None
    attempts: list[AiCoreJsonReplyAttemptsItem]
    data: Any
    grounded: bool | None


class AiCoreAgentRequestConfigVertex(BaseModel):
    project: str = Field(pattern=r"^[a-z0-9][a-z0-9.:-]{0,98}$")
    location: str = Field(pattern=r"^[a-z0-9][a-z0-9-]{0,39}$")
    accessToken: str = Field(min_length=1, max_length=8192)


class AiCoreAgentRequestConfig(BaseModel):
    provider: Literal["openai", "anthropic", "google"]
    model: str = Field(min_length=1, max_length=200)
    apiKey: str | None
    vertex: AiCoreAgentRequestConfigVertex | None


class AiCoreAgentRequestMessagesItemToolCallsItem(BaseModel):
    id: str
    name: str
    args: Any
    signature: str | None


class AiCoreAgentRequestMessagesItem(BaseModel):
    role: Literal["user", "assistant", "tool"]
    content: str
    toolCalls: list[AiCoreAgentRequestMessagesItemToolCallsItem] | None
    toolCallId: str | None
    name: str | None
    isError: bool


class AiCoreAgentRequestToolsItem(BaseModel):
    name: str
    description: str
    parameters: Any


class AiCoreAgentRequest(BaseModel):
    config: AiCoreAgentRequestConfig
    system: str
    messages: list[AiCoreAgentRequestMessagesItem]
    tools: list[AiCoreAgentRequestToolsItem]
    maxOutputTokens: int | None
    thinking: Literal["low"] | None
    timeoutMs: int = Field(ge=1, le=600000)


class AiCoreAgentReplyAttemptsItemUsage(BaseModel):
    promptTokens: int
    completionTokens: int
    totalTokens: int


class AiCoreAgentReplyAttemptsItem(BaseModel):
    status: Literal["ok", "error"]
    attempt: int
    durationMs: int
    usage: AiCoreAgentReplyAttemptsItemUsage | None
    grounded: bool | None
    message: str | None


class AiCoreAgentReplyToolCallsItem(BaseModel):
    id: str
    name: str
    args: Any
    signature: str | None


class AiCoreAgentReply(BaseModel):
    ok: bool
    status: int
    message: str | None
    attempts: list[AiCoreAgentReplyAttemptsItem]
    text: str
    toolCalls: list[AiCoreAgentReplyToolCallsItem]
    stopReason: Literal["tool_use", "end", "max_tokens", "other"] | None


class AiCoreEmbedRequestConfigVertex(BaseModel):
    project: str = Field(pattern=r"^[a-z0-9][a-z0-9.:-]{0,98}$")
    location: str = Field(pattern=r"^[a-z0-9][a-z0-9-]{0,39}$")
    accessToken: str = Field(min_length=1, max_length=8192)


class AiCoreEmbedRequestConfig(BaseModel):
    provider: Literal["openai", "anthropic", "google"]
    model: str = Field(min_length=1, max_length=200)
    apiKey: str | None
    vertex: AiCoreEmbedRequestConfigVertex | None


class AiCoreEmbedRequest(BaseModel):
    config: AiCoreEmbedRequestConfig
    texts: list[str]
    timeoutMs: int = Field(ge=1, le=600000)


class AiCoreEmbedReplyAttemptsItemUsage(BaseModel):
    promptTokens: int
    completionTokens: int
    totalTokens: int


class AiCoreEmbedReplyAttemptsItem(BaseModel):
    status: Literal["ok", "error"]
    attempt: int
    durationMs: int
    usage: AiCoreEmbedReplyAttemptsItemUsage | None
    grounded: bool | None
    message: str | None


class AiCoreEmbedReply(BaseModel):
    ok: bool
    status: int
    message: str | None
    attempts: list[AiCoreEmbedReplyAttemptsItem]
    vectors: list[list[float]]


class AiCoreTranscribeRequestConfigVertex(BaseModel):
    project: str = Field(pattern=r"^[a-z0-9][a-z0-9.:-]{0,98}$")
    location: str = Field(pattern=r"^[a-z0-9][a-z0-9-]{0,39}$")
    accessToken: str = Field(min_length=1, max_length=8192)


class AiCoreTranscribeRequestConfig(BaseModel):
    provider: Literal["openai", "anthropic", "google"]
    model: str = Field(min_length=1, max_length=200)
    apiKey: str | None
    vertex: AiCoreTranscribeRequestConfigVertex | None


class AiCoreTranscribeRequest(BaseModel):
    config: AiCoreTranscribeRequestConfig
    audioBase64: str
    filename: str
    contentType: str
    timeoutMs: int = Field(ge=1, le=600000)


class AiCoreTranscribeReplyAttemptsItemUsage(BaseModel):
    promptTokens: int
    completionTokens: int
    totalTokens: int


class AiCoreTranscribeReplyAttemptsItem(BaseModel):
    status: Literal["ok", "error"]
    attempt: int
    durationMs: int
    usage: AiCoreTranscribeReplyAttemptsItemUsage | None
    grounded: bool | None
    message: str | None


class AiCoreTranscribeReply(BaseModel):
    ok: bool
    status: int
    message: str | None
    attempts: list[AiCoreTranscribeReplyAttemptsItem]
    transcript: str


class AiCoreModelsRequest(BaseModel):
    provider: Literal["openai", "anthropic", "google"]
    apiKey: str = Field(min_length=1, max_length=4096)


class AiCoreModelsReplyModelsItem(BaseModel):
    id: str
    label: str
    created: str | None


class AiCoreModelsReply(BaseModel):
    ok: bool
    models: list[AiCoreModelsReplyModelsItem]
    embeddingModel: str | None
