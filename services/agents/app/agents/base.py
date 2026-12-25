from __future__ import annotations

from dataclasses import dataclass
from typing import Literal


@dataclass(frozen=True)
class Agent:
    """What an agent is told. Its tools, gates, limits and owner stay in the
    TypeScript register (apps/web/src/server/agents/definitions.ts)."""

    type: str
    #: Must equal the register's version, or the runtime will not use this copy.
    version: str
    instructions: str
    thinking: Literal["low"] | None = None
