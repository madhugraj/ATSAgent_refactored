"""The agents whose reasoning runs here, one module each."""

from __future__ import annotations

from app.agents import copilot, expert_interview, followup, jd
from app.agents.base import Agent

AGENTS: dict[str, Agent] = {
    agent.type: agent for agent in (followup.AGENT, copilot.AGENT, jd.AGENT, expert_interview.AGENT)
}
