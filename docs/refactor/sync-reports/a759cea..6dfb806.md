# Sync a759cea -> 6dfb806 (2026-12-14)

Live: `6dfb806db9494c1d49317f0910ed435f312f34b3` = `6dfb806db9494c1d49317f0910ed435f312f34b3`. 65 changed paths.

| result                                    | count |
| ----------------------------------------- | ----- |
| applied (fast-forward / 3-way clean)      | 35    |
| already identical                         | 0     |
| new files placed                          | 22    |
| deleted                                   | 0     |
| conflicts                                 | 8     |
| unresolved paths                          | 0     |
| excluded                                  | 0     |
| Helm conversions for Dev 3 (infra/k8s)    | 0     |
| scripts/ with ../src specifiers rewritten | 7     |

## Conflicts: domain logic (Developer 2)

- `packages/candidates/src/server/erase.server.ts` ← `src/server/erase.server.ts` — 1 conflict hunk(s)
- `packages/storage/src/server/storage.ts` ← `src/server/storage.ts` — 1 conflict hunk(s)

## Conflicts: mechanical

- `.github/workflows/ci.yml` ← `.github/workflows/ci.yml` — 1 conflict hunk(s)
- `apps/web/package.json` ← `package.json` — 1 conflict hunk(s)
- `apps/web/src/lib/apply.functions.ts` ← `src/lib/apply.functions.ts` — 1 conflict hunk(s)
- `apps/web/src/lib/auth.middleware.ts` ← `src/lib/auth.middleware.ts` — 1 conflict hunk(s)
- `apps/web/src/server.ts` ← `src/server.ts` — 2 conflict hunk(s)
- `packages/db/src/server/db.ts` ← `src/server/db.ts` — 1 conflict hunk(s)

## Unresolved paths

## New files (placed app-side unless their directory moved; `domain` per domains.mjs)

- `apps/web/docs/security/rls-cutover.md` (UNMAPPED)
- `apps/web/docs/security/rls-design.md` (UNMAPPED)
- `apps/web/docs/security/soc2-status.md` (UNMAPPED)
- `packages/db/drizzle/pg-migrations/0138_rls_roles.sql` (db)
- `packages/db/drizzle/pg-migrations/0139_rls_policies.sql` (db)
- `packages/db/src/server/rls/enforce.sql` (db)
- `packages/db/src/server/rls/off.sql` (db)
- `packages/db/src/server/rls/policies.sql` (db)
- `packages/db/src/server/rls/shadow.sql` (db)
- `scripts/check-rls-coverage.ts` (UNMAPPED)
- `scripts/check-system-scope.ts` (UNMAPPED)
- `scripts/data-at-rest.test.ts` (UNMAPPED)
- `scripts/encrypt-at-rest.ts` (UNMAPPED)
- `scripts/gen-rls-policies.ts` (UNMAPPED)
- `scripts/link-scope.test.ts` (UNMAPPED)
- `scripts/org-scope.test.ts` (UNMAPPED)
- `scripts/rls-enforce.test.ts` (UNMAPPED)
- `apps/web/src/server/link-scope.ts` (UNMAPPED)
- `apps/web/src/server/org-scope.ts` (org)
- `apps/web/src/server/org-scoped-client.ts` (org)
- `apps/web/src/server/rls-shadow.ts` (UNMAPPED)
- `apps/web/src/server/rls-tables.ts` (UNMAPPED)

## Helm: Dev 3 converts (live infra/k8s/*, ruling 27; not placed)

## Deleted

## Applied

- `apps/web/AGENTS.md` (3-way)
- `apps/web/DEPLOYMENT-GCP.md` (3-way)
- `apps/web/SECURITY.md` (fast-forward)
- `apps/web/docs/er-diagram.md` (3-way)
- `packages/db/src/server/schema.ts` (3-way)
- `apps/web/infra/DEPLOYMENT-HANDOFF.md` (3-way)
- `apps/web/infra/env.production.example` (fast-forward)
- `infra/helm/ats-agent/templates/postgres-cnpg.yaml` (3-way)
- `infra/helm/ats-agent/values.yaml` (3-way)
- `apps/web/roadmap.md` (fast-forward)
- `scripts/screening-call.test.ts` (3-way)
- `apps/web/src/lib/assessment.functions.ts` (3-way)
- `apps/web/src/lib/catalogue.functions.ts` (fast-forward)
- `apps/web/src/lib/collaboration.functions.ts` (3-way)
- `apps/web/src/lib/compensation.functions.ts` (3-way)
- `apps/web/src/lib/document-upload.functions.ts` (fast-forward)
- `packages/comms/src/server/email-outbox.server.ts` (3-way)
- `apps/web/src/lib/interview-confirmations.functions.ts` (fast-forward)
- `apps/web/src/lib/negotiation.functions.ts` (fast-forward)
- `apps/web/src/lib/notifications.functions.ts` (3-way)
- `apps/web/src/lib/nudges.functions.ts` (fast-forward)
- `apps/web/src/lib/offer-response.functions.ts` (fast-forward)
- `apps/web/src/lib/ontology.functions.ts` (3-way)
- `apps/web/src/lib/org.functions.ts` (3-way)
- `apps/web/src/lib/panelist-links.functions.ts` (fast-forward)
- `apps/web/src/lib/panelist-mobile.functions.ts` (fast-forward)
- `apps/web/src/lib/platform.functions.ts` (3-way)
- `apps/web/src/lib/pool-list.server.ts` (fast-forward)
- `apps/web/src/lib/queries.functions.ts` (3-way)
- `apps/web/src/lib/roi.functions.ts` (fast-forward)
- `apps/web/src/lib/slot-offers.functions.ts` (fast-forward)
- `apps/web/src/server/agents/runtime.server.ts` (3-way)
- `packages/security/src/server/crypto.ts` (fast-forward)
- `packages/config/src/server/env.ts` (3-way)
- `apps/web/src/server/voice/worker.ts` (3-way)

## Table owners

```
tables in schema: 161
  agents          23
  ai               9
  analytics        5
  auth             4
  candidates      23
  comms            3
  desk             4
  distribution     5
  integrations     3
  interviews      17
  knowledge        8
  legal            1
  matching         7
  offers          16
  onboarding       6
  org             10
  pipeline         2
  platform         5
  requisitions     6
  voice            4

ok — every table owned
```
