# Phase 9c review: switch-over plan, Python services in the chart, `on` path (#161 to #171)

- **Reviewed:** PRs #161 to #171, at the heads listed below
- **Reviewer:** Claude, taking the reviewer's and Dev 1's and Dev 2's review role at the product owner's request
  on 2026-12-15, because those sessions were out of usage
- **Independence:** limited. The same agent built #163 to #171. A separate Claude session reviewed #163 to #170
  as Dev 1 and Dev 2 on 2026-12-14 and pushed its fixes (body cap and whole-number scores on #165, parser
  concurrency in the chart on #164). #161 and #162 were reviewed fresh here.
- **Date:** 2026-12-15
- **Verdict:** **APPROVED for merge**, with the open items below. Nothing here approves a deploy.

## Checks

| Check                                                                      | Result                                                                                                            |
| -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| CI `verify` and `python-services` on every PR head                         | ✅                                                                                                                |
| All nine 9c PRs merged together locally                                    | ✅ after two fixes: the #167/#168 import clash (keep both imports) and identity headers in #167's isolation tests |
| `ruff check app tests`, `mypy app`, `pytest` per service, merged together  | ✅ \_template 18, parser 61, matching-ml 37, analytics-ml 73                                                      |
| `turbo typecheck`, lint, prettier, contract drift, merged together         | ✅ (lint 0 errors)                                                                                                |
| 9c TypeScript tests (shadow, helm, deploy, service fetch, tokens) together | ✅ except the database-backed cases, which run in CI only                                                         |
| Main CI after each merge                                                   | Recorded in the merge PRs' checks                                                                                 |

## Per PR

| PR   | What                                                                    | Verdict                                                                  |
| ---- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| #161 | Pilot customer named generically in docs, test names and evidence paths | ✅ no customer name left in the tree; comment and file-path changes only |
| #162 | DPDP rights and retention design, review gaps closed (one doc)          | ✅ design text only; no names, IDs or infrastructure details             |
| #163 | Phase 9c plan, team brief (Dev 4), plan §9                              | ✅                                                                       |
| #164 | Helm chart: the three services with `off`, `shadow`, `on`               | ✅                                                                       |
| #165 | Service callers through `serviceFetch`, the `on` path                   | ✅                                                                       |
| #166 | Analytics shadow caller                                                 | ✅                                                                       |
| #167 | Parser: child-process timeout, concurrency cap, bad content-length 400  | ✅                                                                       |
| #168 | Request identity headers, plus the org id from system-scope callers     | ✅                                                                       |
| #169 | Service images and secrets in `deploy-helm.sh`                          | ✅                                                                       |
| #170 | Platform page to issue the three service tokens                         | ✅                                                                       |
| #171 | Org id from the labour-policy caller, `parseOrgId`, tests               | ✅ keeps #168's plain `orgId` argument (product owner, 2026-12-15)       |

## Open items (not blockers for merge)

1. The service images were never built here; the first build is in the deploy (`deploy-helm.sh`).
2. D.6's pre-upgrade health check of the new images is not added.
3. Rotating a live service token gives 401s until that service's secret is updated; rotate only alongside a
   secret update.
4. The token page has no step-up re-authentication before a rotation.
5. Going straight to `on` (plan decision 11) means the §5 pass marks were met on fixtures only, not production
   data. Watch each service's fallback count after the deploy; any rise means setting it back to `off`.
