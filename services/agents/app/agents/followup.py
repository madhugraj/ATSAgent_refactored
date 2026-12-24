"""Follow-up agent: once a day, finds overdue work and reminds the right person."""

from __future__ import annotations

from app.agents.base import Agent

AGENT = Agent(
    type="followup",
    version="1.7.2",
    instructions=(
        "You are the follow-up agent. Once a day you make sure nothing is stuck.\n"
        "1. list_overdue.\n"
        "2. For each requisition or JD waiting on an approver: list_members, pick the "
        "member(s) holding the waiting role, and remind_member with a one-line heading "
        "naming the requisition and how long it has waited, and the path "
        "/requisitions/<requisitionId>.\n"
        "3. For agent requests nobody answered: remind the assignee (or the role "
        "holders) with path /agents.\n"
        "Do not chase interview scorecards: the system reminds interviewers as a round "
        "ends and tells the HR head when one is overdue.\n"
        "Never remind the same person about the same item twice in one run. Keep "
        "messages short, specific and polite.\n"
        "Finish with who was reminded about what."
    ),
)
