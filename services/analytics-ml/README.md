# `services/analytics-ml`: the analytics computations, in Python

Phase 9 of the refactor ([plan §9](../../docs/refactor/02-implementation-plan.md)) adds Python
services **next to** the TypeScript app, not instead of it. This service is the Python port of
three deterministic, AI-free, advisory computations. Nothing automated acts on their numbers.

| Route                    | TypeScript reference (the answer)                                                                   |
| ------------------------ | --------------------------------------------------------------------------------------------------- |
| `POST /selection-parity` | `packages/matching/src/server/bias.server.ts` `selectionParity` (four-fifths rule by intake source) |
| `POST /pool-coverage`    | `apps/web/src/lib/pool-coverage.ts` `computeCoverage` and `summariseCoverage`                       |
| `POST /demand-outlook`   | `apps/web/src/lib/demand-outlook.ts` `roleTrends`, `historyQuarters` and `rankOutlook`              |
| `GET /healthz`           | open liveness check                                                                                 |

The payload carries the input rows; the service reads no database and stores nothing. The
market signal in the demand outlook comes from AI/web research on the TS side and arrives as
labelled input.

## How it is called

The TS caller is `apps/web/src/server/analytics/shadow.ts`, switched per computation by the
service mode (`off | shadow | on`, `apps/web/src/server/service-mode.ts`):

- **off**: TS only.
- **shadow**: TS answers; the service gets the same request in the background and the
  differences are logged as counts and numeric deltas only.
- **on**: the service answers; any error, timeout or invalid reply falls back to the TS result.

## Parity: same numbers as TypeScript

Pass mark (switchover plan §5): exactly the same numbers as TypeScript on a fixed snapshot.
`scripts/parity/analytics-ml.ts` runs one fixed synthetic snapshot, edge cases and seeded
generated cases through the **real** TS functions, and through this service in-process
(FastAPI `TestClient`, via `scripts/parity/analytics-ml.py`: no network, no listening port).
It compares every served field exactly and exits non-zero on any difference. It prints counts
and deltas only. Selection parity reads applications, so its synthetic rows go into a throwaway
organisation in a **local** test database and are deleted afterwards.

```sh
# from the repo root, with a local migrated test database
DATABASE_URL=postgres://…@127.0.0.1:…/<test db> SESSION_SECRET=… bun scripts/parity/analytics-ml.ts
bun scripts/parity/analytics-ml.ts --seed 7 --cases 300   # more generated cases
```

Re-run it whenever the TS modules above change (for example after a live sync). The JavaScript
behaviour the port has to copy, pinned in `tests/test_js_semantics.py`:

- `Math.round` rounds halves up (`js_round`; `floor(x + 0.5)` is wrong at the edges);
- quarters are counted from UTC year and month;
- a demand whose skills are all blank divides by zero in TS (`NaN`), so every person counts as a
  partial fit;
- when two trends share a role key, the later one names the role (`Map.set`);
- score ties are broken by `localeCompare` with no locale (ICU root order, `locale_key`), measured
  for printable ASCII. Role names outside ASCII fall back to code-point order and could differ.

`tests/test_analytics_parity.py` and `tests/golden/` are the older hand-quoted fixtures. They
stay as fast unit tests; the parity script is the check against real TS output.

## Stack and commands

Python 3.12, FastAPI + Uvicorn, Pydantic v2, `uv` (lockfile committed), `pytest`, `ruff`,
`mypy --strict`.

```sh
uv sync --locked            # deps
uv run pytest -q            # tests
uv run ruff check app tests
uv run mypy app             # strict
bun tools/contracts/generate.mjs --check   # from the repo root (needs bun)
```

CI (`.github/workflows/ci.yml`, job `python-services`) runs all of the above.

## Layout

```
app/main.py               FastAPI app: the three routes + /healthz
app/analytics.py          the computations and the JS semantics they copy
app/auth.py               service-token dependency (SERVICE_TOKENS, constant-time compare)
app/request_identity.py   x-org-id / x-request-id: required, logged on every line
app/contracts_gen/        GENERATED Pydantic models from the zod contracts; do not edit
tests/                    pytest; golden contract fixtures shared with the TS side
Dockerfile                uv base, non-root user, EXPOSE 8080, /healthz healthcheck
```

The request and response contracts are authored in zod
(`apps/web/src/lib/analytics-shadow.contract.ts`, `apps/web/src/lib/service-identity.contract.ts`)
and generated here by `tools/contracts/generate.mjs`. CI fails on drift. A request outside its
contract gets a generic 422 that echoes nothing.

## Rules (plan §9; review and CI enforce them)

1. **No database access.** TS sends the data; the service stores nothing.
2. **Called only from TS server code**, with this service's own token.
3. **Every request carries `x-org-id` (a UUID) and `x-request-id`** (1–128 of
   `A-Z a-z 0-9 . _ : -`). Every route but `GET /healthz` answers a generic 400 without both, and
   both end every log line written for the request.
4. **No AI provider keys and no AI calls.** These computations need none.
5. **Contracts come from zod** (above).
6. **Agents never call Python directly.** Agent tools call TS cores, which may call services.
7. **No candidate data at rest**, and logs carry counts only.

## Service tokens

`app/auth.py` checks `Authorization: Bearer <token>` against the **`SERVICE_TOKENS`** env var
(comma-separated) with a constant-time compare and a generic 401. An empty `SERVICE_TOKENS` fails
closed. The TS caller presents the `analytics-ml` row of `service_tokens` (`serviceTokenFor`).
