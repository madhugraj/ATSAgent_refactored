# `services/agents`: how agents reason, in Python

Holds an agent's instructions, decides what the model re-reads each turn, and says what happens after
an answer without a tool call. It is stage 2 of moving AI work to Python
(`docs/refactor/python-ai-migration-plan.md`). Agents move here one at a time.

**Off by default, and not deployed yet.** It is not in the Helm chart.

| Agent                                  | Module                           |
| -------------------------------------- | -------------------------------- |
| Follow-up agent                        | `app/agents/followup.py`         |
| Aditi (the agent, not the chat window) | `app/agents/copilot.py`          |
| JD agent                               | `app/agents/jd.py`               |
| Role expert interview agent            | `app/agents/expert_interview.py` |
| Requisition agent                      | `app/agents/requisition.py`      |
| Publishing agent                       | `app/agents/publishing.py`       |
| Screening agent                        | `app/agents/screening.py`        |
| Interview coordinator                  | `app/agents/interview.py`        |
| Sourcing agent                         | `app/agents/sourcing.py`         |
| Distribution agent                     | `app/agents/distribution.py`     |
| Organisation context agent             | `app/agents/org_context.py`      |
| Labour law & policy agent              | `app/agents/labour_policy.py`    |
| Intake & matching agent                | `app/agents/intake.py`           |
| Evaluation agent                       | `app/agents/evaluation.py`       |
| Pre-onboarding & release agent         | `app/agents/onboarding.py`       |
| Offer agent                            | `app/agents/offer.py`            |
| L1, L2 and L3 panel agents             | `app/agents/panel.py`            |
| Voice Guard                            | `app/agents/voice_guard.py`      |

The five phone-call agents aren't here. They talk live, so they move with the live voice work
(stage 4 of the plan).

## Who does what

The agent runtime (`apps/web/src/server/agents`) is the only caller and keeps everything with an
effect: the run's record, tools, approvals, run limits, loop detection, audit, and the agent register
(version, owner, permissions, must-never list). It also makes the model call, through the AI gateway,
so spend caps, consent and the usage ledger are unchanged.

This service has no keys, no database and no need for the internet. It keeps nothing between calls
and logs no content.

| Route              | Asked                               | Answers                                          |
| ------------------ | ----------------------------------- | ------------------------------------------------ |
| `POST /v1/prepare` | before each model call              | the instructions, and old tool results shortened |
| `POST /v1/next`    | after an answer that called no tool | finish, nudge once, or give up with a reason     |
| `GET /healthz`     |                                     |                                                  |

Every route but `/healthz` needs the `agents` service token, `x-org-id` and `x-request-id`.

## Switching an agent over

On the app, set `AGENTS_SERVICE_URL` and `AGENTS_IN_PYTHON` (agent types separated by commas; there is
no "all"). Removing an agent from the list switches it back.

Neither question has a side effect, so when the service is down, or its answer isn't acceptable, the
turn carries on with TypeScript's answer and the app logs `agents.reasoning_fallback`. The runtime
accepts an answer only when:

- the instructions are the registered ones, word for word, with the safety rules first;
- only tool results were shortened, and untrusted text is still inside its fence;
- a cut-off reply is not called finished, and a run is nudged only once.

## Moving another agent

1. Add its module in `app/agents/` and list it in `app/agents/__init__.py`.
2. Raise its version in `definitions.ts` and in the module, then run `bun run agents:lock`.
3. Add it to `IN_PYTHON` in `scripts/agent-reasoning.test.ts` and renew the cases:
   `UPDATE_TURNS=1 bun test scripts/agent-reasoning.test.ts`
4. Run its evals with the service on.

While both copies exist, an instruction change goes into both. The tests fail if only one changes.

## Commands

```sh
uv sync && uv run pytest -q && uv run ruff check app tests && uv run mypy app
```
