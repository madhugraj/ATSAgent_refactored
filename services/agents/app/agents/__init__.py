"""The agents whose reasoning runs here, one module each."""

from __future__ import annotations

from app.agents import (
    copilot,
    distribution,
    evaluation,
    expert_interview,
    followup,
    intake,
    interview,
    jd,
    labour_policy,
    offer,
    onboarding,
    org_context,
    panel,
    publishing,
    requisition,
    screening,
    sourcing,
    voice_guard,
)
from app.agents.base import Agent

AGENTS: dict[str, Agent] = {
    agent.type: agent
    for agent in (
        followup.AGENT,
        copilot.AGENT,
        jd.AGENT,
        expert_interview.AGENT,
        requisition.AGENT,
        publishing.AGENT,
        screening.AGENT,
        interview.AGENT,
        sourcing.AGENT,
        distribution.AGENT,
        org_context.AGENT,
        labour_policy.AGENT,
        intake.AGENT,
        evaluation.AGENT,
        onboarding.AGENT,
        offer.AGENT,
        voice_guard.AGENT,
        *panel.AGENTS,
    )
}
