# `services/matching-ml`: the matching scorer's arithmetic in Python

Computes the numeric half of a CV-to-requisition match. The TypeScript scorer
(`scoreCandidate` in `packages/matching/src/server/matching.server.ts`) makes the AI call, then sends
the extracted numbers here. This service returns seven whole-number scores from 0 to 100.

**TypeScript is the reference.** When the two disagree, fix the Python, or raise the TypeScript
behaviour as a question. Never change the TypeScript scoring to match this service.

## What it computes

| Score               | Rule                                                                                                 |
| ------------------- | ---------------------------------------------------------------------------------------------------- |
| `experience`        | 100 inside the band, minus 22 points per year outside it on either side; no maximum means open-ended |
| `career`            | penalties for short tenures, gaps, job changes, no progression and stale skills (`app/career.py`)    |
| `impact_innovation` | 60% impact, 40% innovation                                                                           |
| `skills`            | the AI's score, passed through                                                                       |
| `education`         | the AI's score, passed through                                                                       |
| `social`            | the blended social score, passed through                                                             |
| `overall`           | the weighted sum of the six and the organisation's own dimensions                                    |

It never returns a recommendation. The gates, holds, risk flags and shortlist stay in TypeScript, so
this service cannot select, reject or hold anyone.

## API

| Route          | Auth                      | Answer                                                           |
| -------------- | ------------------------- | ---------------------------------------------------------------- |
| `GET /healthz` | none                      | `{"ok": true}`                                                   |
| `POST /score`  | bearer token and identity | the scores, career flags and metrics, and weighted contributions |

- **Token:** `Authorization: Bearer <token>`, checked in constant time against `SERVICE_TOKENS`
  (comma-separated). An empty list refuses everything. A missing or wrong token gets a generic 401.
- **Identity:** `x-org-id` (a UUID) and `x-request-id`. Without both, every route but `/healthz`
  answers a generic 400. Both ids end every log line written for the request.
- **`now`** in the payload is the scoring time, so both engines measure the same durations.
- A payload that cannot be scored gets a generic 422.

The request and response shapes come from `apps/web/src/lib/matching-shadow.contract.ts`. The models
in `app/contracts_gen/` are generated: edit the zod schema and run `bun tools/contracts/generate.mjs`.

## How the app uses it

`apps/web/src/server/matching/shadow.ts` is the only caller. `MATCHING_SERVICE_MODE` decides what
happens to the answer:

| Mode     | Served to users                                                                  |
| -------- | -------------------------------------------------------------------------------- |
| `off`    | TypeScript scores; this service is not called                                    |
| `shadow` | TypeScript scores; the differences are logged as numbers                         |
| `on`     | this service's scores; TypeScript scores on any error, timeout or invalid answer |

## Rules

- No database, no AI provider keys, no outbound calls, nothing written to disk.
- No CV text, names or links in the payload. Employment rows (company, title, dates) are included,
  because the career score needs them; never log them.
- Logs hold timings and numbers only.

## Layout

```
app/main.py              FastAPI app and routes
app/scoring.py           experience band, blend, custom dimensions, weighted sum
app/career.py            career metrics and penalties; JavaScript rounding and addition
app/auth.py              service-token check
app/request_identity.py  x-org-id and x-request-id
app/contracts_gen/       generated models, do not edit
tests/                   unit tests; golden request headers shared with TypeScript
```

## Checks

From this directory (CI runs these in the `python-services` job):

```sh
uv sync --locked
uv run ruff check app tests
uv run mypy app
uv run pytest -q
```

From the repo root:

```sh
bun tools/contracts/generate.mjs --check
bun scripts/parity/matching-ml.ts
```

## Parity with TypeScript

`scripts/parity/matching-ml.ts` runs the real TypeScript scorer and this service on the same inputs:
the `eval:matching` scenarios and about 10,000 seeded synthetic candidates. It needs `uv sync` and
`bun install` first, takes under a minute, and uses no network, port, database or AI call. CI does not
run it. **Run it after any change to the scorer, `packages/matching/src/shared/career.ts`, the payload
or this service.** `--seed=2` gives a different set and `--requisitions=1000` a larger one.

It exits 1 unless every pass mark in `docs/refactor/phase9c-switchover-plan.md` §5a is met:

- each score equal in at least 99% of cases and never more than 1 point apart;
- Spearman of `overall` at least 0.99 in every requisition with 10 or more candidates;
- no change to the auto-shortlist or to any requisition's top 10;
- every `eval:matching` scenario passes with this service's scores.

**Known gap (2026-12-24): the check fails today**, on candidates whose work history is already on file.
The scorer uses the stored history for its own career score but sends this service only the history the
model returned, which is empty in that case, so `career` comes back as the neutral 60. The fix belongs in
the payload in `scoreCandidate`. The other cases match exactly. Delete this paragraph once it is fixed.

The scenarios use stand-in model answers kept in `scripts/parity/matching-ml.cases.ts`; a new scenario
needs one. `bun run eval:matching` tests the live model.

Things that have broken parity before: JavaScript regexes treat only ASCII as letters and digits,
`Math.round` sends halves up, and Python's `sum()` corrects float error where JavaScript does not. The
TypeScript scorer reads CV dates in the process's time zone and this service uses UTC, so they agree
only while the app runs in UTC.
