# Moving the agents and AI calls to Python

**Status:** draft for review. The product owner approved the key-handling change in section 4 on 25 December 2026.
The other decisions in section 9 are still open. No code has changed.
**Written:** 25 December 2026, from `ATSAgent_refactored` main at `a96d61b`.
**Where the work happens:** `ATSAgent_refactored` only. The live repo is not touched.

## 1. What "in Python" will mean

Python does the thinking. TypeScript keeps the authority.

| Moves to Python                                        | Stays in TypeScript                                                            |
| ------------------------------------------------------ | ------------------------------------------------------------------------------ |
| Every request to an AI provider, and reading the reply | Sign-in, organisation boundaries and the database                              |
| Failover between providers                             | Provider keys at rest, spend caps, consent, the usage ledger, training capture |
| Prompts and prompt assembly                            | The tools' effects: anything that reads or changes hiring data                 |
| Agent instructions and the choice of next step         | Approvals, "a person decides" gates, taint holds, run limits, audit            |
| Live voice sessions with the model (last)              | The agent register: version, owner, permissions, must-never list               |

**Why the right-hand side stays.** An agent tool runs the same code as the button a recruiter clicks. Moving those
tools means rewriting the hiring logic and the organisation boundary in a second language, which is a full backend
rewrite. It would also give Python direct database access, which the security rules forbid. Nothing about AI quality
needs it.

## 2. What there is to move (measured)

| Part                                               | Size                  | Note                                                                        |
| -------------------------------------------------- | --------------------- | --------------------------------------------------------------------------- |
| AI gateway (`packages/ai`, `ai-gateway.server.ts`) | 3,216 lines, one file | The only file in the app or packages that contacts a provider               |
| Places that call the gateway                       | 56 calls in 39 files  | They don't need to change in stage 1                                        |
| Agent run loop (`runtime.server.ts`)               | 3,436 lines           | One line in it calls the model; the rest is mostly gates, saving and limits |
| Agent definitions and instructions                 | 2,051 lines           | 25 agents in the lock file                                                  |
| All agent code (`server/agents`)                   | about 25,000 lines    | Mostly tools and database work, which stay                                  |
| Agent evals (`scripts/evals`)                      | existing suite        | Every live agent must still pass                                            |

## 3. Stages

Each stage is useful alone and can be switched back to TypeScript with one setting.

### Stage 0. Clear the way

1. Merge the open Python service PRs (#207, #204, #205, #206, #165).
2. Merge the live sync PRs (#178 to #203). 11 of them change the agents or the AI package, so starting
   earlier means doing work twice.
3. Sync any later live fixes that touch the same agent code.
4. Agree the rule changes in section 4.

### Stage 1. All AI calls go through Python

A new service, `services/ai-core`, takes over the inside of the gateway: building the provider request, sending it,
retrying, failing over and reading the reply.

- `aiJson`, `aiResearchJson`, `aiAgentStep`, `aiTranscribe` and `aiEmbed` keep their names and inputs. Inside, they
  check consent and spend, call Python, then write the ledger and training rows. So the 56 calls move with no edit.
- Python reports the tokens for **every** attempt, including failed ones, so the ledger stays exact.
- The untrusted-text fence, injection rules and output checks stay in TypeScript for this stage.
- The settings page's list of available models also contacts providers directly, so it moves too.
- Order: `aiEmbed`, `aiJson`, `aiResearchJson`, `aiTranscribe`, then `aiAgentStep`.

**Result:** every AI call except live voice is made by Python, including each agent step.

### Stage 2. The agents' reasoning moves

Python gets the agents' instructions, prompt assembly, history trimming and choice of next step. For each step,
TypeScript sends the run so far and the allowed tools. Python answers "call these tools" or "finished". TypeScript
checks the answer against the gates and carries it out.

- Python holds no state between steps, so a restart loses nothing.
- Agents move one at a time, lowest risk first. Calling, offer and negotiation agents go last.
- Each move raises that agent's version, refreshes the lock file and must pass that agent's evals.
- The lock must cover the Python instructions too, or they could change without a version bump.

### Stage 3. The other prompts move

CV reading, job descriptions, screening, assessments, offers, Aditi and the hiring desk move one area at a time. Do this
where Python helps the team; stage 1 already covers the calls themselves.

### Stage 4. Live voice

Phone calls are live audio, where a small delay is audible. This needs its own design and test calls, and stays in
TypeScript until stages 1 and 2 are stable.

### Stage 5. Remove the old TypeScript paths

One release after each part has run cleanly in production, in its own PR.

## 4. Rules that must change first

The project rules currently say Python holds no provider keys and that every AI call goes through the TypeScript
gateway. The product owner approved letting provider keys pass through `ai-core` on 25 December 2026. The other
two rows follow from it. The changes are written into `AGENTS.md` and rule 4 of the Phase 9 plan, and apply only once
`ai-core` exists. The other Python services stay without keys or internet access.

| Today                                          | Proposed                                                                                                                                                 |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No provider keys in Python                     | TypeScript sends the organisation's key with each call over the private network. Python uses it in memory for that call only: never stored, never logged |
| Python services can't reach the internet       | `ai-core` alone may reach the AI providers' addresses, and nothing else                                                                                  |
| Only the TypeScript gateway contacts providers | Only `ai-core` contacts providers, and only the TypeScript gateway may call `ai-core`                                                                    |

For Google models on the platform's own cloud account, `ai-core` signs in with its own cloud identity, so there is no key
to send. A cloud admin has to grant that access.

**The trade-off:** a second service will handle customers' AI keys and candidate text. That needs a security review
before it goes live, plus a test that proves keys and candidate text never reach its logs.

## 5. How we prove nothing changed

AI answers differ from run to run, so comparing answers proves little. We compare what can be exact:

1. **Requests:** for the same input, Python must build the same provider request as TypeScript, field for field, for all
   three providers.
2. **Replies:** both must read the same recorded reply the same way: text, tool calls, stop reason, tokens and errors.
3. **Failures:** time-outs, rate limits, bad keys, cut-off answers and failover must behave the same.
4. **Agents:** the scripted evals must pass on the Python path, including every safety scenario.
5. **Real model runs:** a small set for each agent, with outgoing mail and calls switched off, before that agent goes live.

Checks 1 to 4 use no real candidate data and cost nothing in AI spend.

**In production:** one low-risk feature first, then a few at a time. Sending every call twice to compare would double the
AI bill, so we won't. If `ai-core` can't be reached, the call uses the TypeScript path. A call that already reached a
provider is not repeated, so it can't be billed twice.

## 6. Main risks

| Risk                                     | How it's handled                                                                   |
| ---------------------------------------- | ---------------------------------------------------------------------------------- |
| Two copies of the agent code drift apart | No other agent changes during an agent's move; the old copy goes one release later |
| Live fixes keep changing the same files  | Stage 0 first, then a freeze on the part being moved                               |
| One service failure stops all AI         | At least two copies running, health checks, TypeScript fallback for one release    |
| Extra delay per call                     | One added step on the private network; measured before switching on                |
| A safety gate is lost                    | Gates stay in TypeScript, and the safety evals must pass                           |

## 7. Who does what

| Work                                             | Owner (proposed)             |
| ------------------------------------------------ | ---------------------------- |
| Rule changes, go-live approvals                  | Product owner                |
| `ai-core` service                                | AI Engineer                  |
| TypeScript side of the gateway, comparison tests | Dev 1                        |
| Agent instructions and evals                     | Dev 2, with the AI Engineer  |
| Deployment, network rules, cloud identity        | Dev 3, with the cloud admin  |
| Security review                                  | Someone who built none of it |

## 8. When it goes live

Stage 1 can be built and tested before the cut-over, but it ships after it. The cut-over should change where the app runs
and nothing about how it behaves, so that any problem has one possible cause.

## 9. Decisions needed

1. **Approved (product owner, 25 December 2026):** the split in section 1: Python does the thinking, TypeScript keeps data and approvals.
2. **Approved (product owner, 25 December 2026):** customers' AI keys may pass through `ai-core`, as section 4 sets out.
3. **Open:** confirm owners in section 7.
