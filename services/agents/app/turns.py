"""One turn of an agent, as two pure questions the runtime asks.

``prepare``, before the model is called: what should it read?
``next_move``, after it answers without calling a tool: what happens now?

Nothing here is kept between calls, and nothing here acts. The runtime checks
each answer, calls the model through the AI gateway, and runs tools behind its
own gates and limits.
"""

from __future__ import annotations

import re
from typing import Literal

from app.agents.base import Agent
from app.contracts_gen.agent_reasoning_contract import (
    AgentNextReply,
    AgentNextRequest,
    AgentPrepareRequest,
)

#: The newest messages the model always reads in full.
KEEP_WHOLE = 8
#: Older tool results are cut to this many characters, so a long run's cost
#: does not grow with every earlier result.
MAX_OLD_RESULT = 700
_FENCED = re.compile(r"\A(<untrusted_data[^>]*>\n)([\s\S]*)(\n</untrusted_data>)\Z")

NUDGE = (
    "Your last reply was cut off at the length limit before you did anything. "
    "Do not think out loud or repeat your reasoning: call the next tool now, or, "
    "if you are finished, reply with a short summary."
)
GIVE_UP = (
    "The agent's replies were cut off at the length limit twice without acting. "
    "Try again; if it repeats, the agent's instructions need a look."
)

_LONE_SURROGATE = re.compile("[\ud800-\udfff]")


def _units(text: str) -> int:
    """``text.length`` in JavaScript, which counts UTF-16 units."""
    return len(text.encode("utf-16-le")) // 2


def _cut(text: str, units: int) -> str:
    """``text.slice(0, units)``; half an emoji left at the end becomes U+FFFD."""
    raw = text.encode("utf-16-le")[: units * 2]
    return _LONE_SURROGATE.sub("\ufffd", raw.decode("utf-16-le", "surrogatepass"))


def shortened(content: str) -> str | None:
    """An old tool result, cut; None when it is short enough. The fence stays closed."""
    length = _units(content)
    if length <= MAX_OLD_RESULT:
        return None
    note = f"\n[… shortened: {length - MAX_OLD_RESULT} more characters are in the run trail]"
    fenced = _FENCED.match(content)
    if fenced:
        return f"{fenced[1]}{_cut(fenced[2], MAX_OLD_RESULT)}{note}{fenced[3]}"
    return _cut(content, MAX_OLD_RESULT) + note


def prepare(agent: Agent, request: AgentPrepareRequest) -> dict[str, object]:
    system = f"{request.rules}\n\n{agent.instructions}"
    if request.context is not None:
        system = f"{system}\n\n{request.context}"
    old = request.messages[: max(0, len(request.messages) - KEEP_WHOLE)]
    cuts = [
        {"index": i, "content": content}
        for i, message in enumerate(old)
        if message.role == "tool" and (content := shortened(message.content)) is not None
    ]
    return {"system": system, "thinking": agent.thinking, "shortened": cuts}


def next_move(request: AgentNextRequest) -> AgentNextReply:
    move: Literal["nudge", "finish", "give_up"] = "finish"
    # Cut off at the length limit is not an answer: ask once more, then stop
    # with the reason rather than call a fragment "done".
    if request.stopReason == "max_tokens":
        move = "give_up" if request.nudged else "nudge"
    said = {"nudge": NUDGE, "give_up": GIVE_UP, "finish": None}[move]
    return AgentNextReply(move=move, message=said)
