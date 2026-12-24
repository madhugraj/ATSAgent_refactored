# `services/ai-core`: the AI gateway's provider calls in Python

Sends one gateway call to one AI provider and reads the reply. It is stage 1 of moving AI work to
Python (`docs/refactor/python-ai-migration-plan.md`).

**Connected, and off by default.** `packages/ai/src/server/ai-core-client.ts` sends calls here only
when the deployment asks for it. Nothing deploys this service yet: it is not in the Helm chart.

## Who does what

| The gateway (TypeScript) keeps                            | This service does                          |
| --------------------------------------------------------- | ------------------------------------------ |
| keys at rest, Google sign-in                              | builds the provider's request              |
| spend caps, consent, usage ledger, training capture       | sends it once, under one deadline          |
| choosing the provider and model, failover, pauses         | reads the reply, the tokens and the errors |
| prompts, the untrusted-text fence, checks on model output |                                            |
| live voice                                                |                                            |

## API

| Route                 | Gateway function           |
| --------------------- | -------------------------- |
| `POST /v1/json`       | `aiJson`, `aiResearchJson` |
| `POST /v1/agent-step` | `aiAgentStep`              |
| `POST /v1/embed`      | `aiEmbed`                  |
| `POST /v1/transcribe` | `aiTranscribe`             |
| `POST /v1/models`     | `listProviderModels`       |
| `GET /healthz`        | none                       |

Every route but `/healthz` needs the service token, `x-org-id` and `x-request-id`, like the other
services. The shapes come from `packages/ai/src/server/providers.contract.ts`; the models in
`app/contracts_gen/` are generated.

A provider failure is a normal `200` answer with `ok: false`. `attempts` lists every provider
request, failed ones included, and the gateway must write one ledger row for each.

## The customer's key

This is the only Python service that receives one, under the exception in `apps/web/AGENTS.md`.

- It arrives with each call, is used for that call and is never stored or logged.
- Error text from libraries is never returned or logged, because it can quote the key.
- Only the AI providers' own addresses can be reached. Redirects are not followed.
- For Vertex AI the gateway sends a short-lived access token, never the account's private key.

`tests/test_key_safety.py` holds these rules. A security review is needed before go-live.

## Same behaviour as TypeScript

`packages/ai/test/ai-core-recordings.test.ts` runs the real gateway on a fake network and records
what it sends, logs and returns. `tests/test_gateway_parity.py` replays the recordings here: requests
must match byte for byte. If the gateway changes, that test fails in CI until the recordings are
renewed and this service follows:

```sh
UPDATE_RECORDINGS=1 bun test packages/ai/test/ai-core-recordings.test.ts
```

Four differences are deliberate:

- **A reply that breaks off or times out half-way** is a normal failure here, with any tokens
  reported so far. In TypeScript it throws and leaves no ledger row.
- **OpenAI transcription tokens** are read correctly. TypeScript looks for them under the wrong
  names and logs zero.
- **Broken characters** (half of an emoji, left by cutting text) are sent as `U+FFFD`.
- **An unreadable embedding reply** is a failure here. In TypeScript it throws.

## Switching it on

Two settings on the app, and a token for `ai-core` in `service_tokens`:

| Setting            | Value                                                               |
| ------------------ | ------------------------------------------------------------------- |
| `AI_CORE_URL`      | the service's address                                               |
| `AI_CORE_FEATURES` | `AI_FEATURES` slugs separated by commas, or `all`; empty means none |

`model_list` in that list is the settings page's list of models. Without either setting every call
uses the TypeScript path, so removing a slug switches that feature back. Live voice never comes here.

The organisation must not pay twice for one call, so:

- **Nothing was sent** (no connection, no token, no organisation, or this service refused the call):
  the TypeScript path makes the call, and the app logs `ai_core.fallback`.
- **It may have been sent** (no reply, a 5xx, an unreadable reply): the call fails and is not repeated
  through TypeScript. The app logs `ai_core.failed`, and the organisation's second provider takes
  over as after any provider failure.
- The app waits longer than this service's own time limit. The two paths never both run one call.

`packages/ai/test/ai-core-gateway.test.ts` holds these rules. It also runs every recorded case with
`ai-core` on, using this service's real answers (`tests/golden/service-replies.json`). Renew those
after a deliberate change:

```sh
UPDATE_REPLIES=1 uv run pytest -q tests/test_gateway_parity.py
```

Still needed before go-live: the Helm chart entry, with network access to the AI providers only; a row
for the token on the platform console; a security review; a successful call with a real key.

## Commands

```sh
uv sync && uv run pytest -q && uv run ruff check app tests && uv run mypy app
```
