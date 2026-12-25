"""The agents whose reasoning runs here, one module each."""

from __future__ import annotations

from app.agents import (
    copilot,
    distribution,
    expert_interview,
    followup,
    interview,
    jd,
    org_context,
    publishing,
    requisition,
    screening,
    sourcing,
)
from app.agents.base import Agent

AGENTS: dict[str, Agent] = {
    module.AGENT.type: module.AGENT
    for module in (
        followup,
        copilot,
        jd,
        expert_interview,
        requisition,
        publishing,
        screening,
        interview,
        sourcing,
        distribution,
        org_context,
    )
}
