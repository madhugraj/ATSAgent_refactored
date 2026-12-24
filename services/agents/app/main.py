"""ATSAgent agents service: how an agent reasons, in Python.

The agent runtime (apps/web/src/server/agents) is the only caller. It keeps
everything with an effect: the run's record, tools, approvals, limits, audit,
and the model call itself, which goes through the AI gateway. This service has
no keys, no database and no need for the internet, and logs no content.
"""

from __future__ import annotations

import logging
import os

from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse

from app import turns
from app.agents import AGENTS
from app.agents.base import Agent
from app.auth import require_service_token
from app.contracts_gen.agent_reasoning_contract import (
    AgentNextReply,
    AgentNextRequest,
    AgentPrepareReply,
    AgentPrepareRequest,
)
from app.request_identity import RequestIdentityMiddleware, install_log_identity

SERVICE_NAME = os.environ.get("SERVICE_NAME", "agents")
logger = logging.getLogger(f"ats.service.{SERVICE_NAME}")
logging.basicConfig(level=logging.INFO)

app = FastAPI(title="atsiq-agents-service", docs_url=None, redoc_url=None, openapi_url=None)
app.add_middleware(RequestIdentityMiddleware)
install_log_identity()


@app.exception_handler(RequestValidationError)
async def bad_request(request: Request, _error: RequestValidationError) -> JSONResponse:
    """FastAPI's own answer repeats the input, which holds a run's content."""
    logger.warning("agents.bad_request path=%s", request.url.path)
    return JSONResponse({"error": "bad request"}, 422)


def _agent(kind: str, version: str) -> Agent:
    agent = AGENTS.get(kind)
    if agent is None:
        raise HTTPException(404, "unknown agent")
    if agent.version != version:
        raise HTTPException(409, "another version")
    return agent


@app.get("/healthz")
async def healthz() -> dict[str, bool]:
    return {"ok": True}


@app.post("/v1/prepare", dependencies=[Depends(require_service_token)])
async def prepare(request: AgentPrepareRequest) -> AgentPrepareReply:
    agent = _agent(request.agent, request.version)
    reply = AgentPrepareReply.model_validate(turns.prepare(agent, request))
    logger.info(
        "agents.prepared agent=%s version=%s messages=%d shortened=%d",
        agent.type,
        agent.version,
        len(request.messages),
        len(reply.shortened),
    )
    return reply


@app.post("/v1/next", dependencies=[Depends(require_service_token)])
async def next_move(request: AgentNextRequest) -> AgentNextReply:
    agent = _agent(request.agent, request.version)
    reply = turns.next_move(request)
    logger.info("agents.next agent=%s version=%s move=%s", agent.type, agent.version, reply.move)
    return reply
