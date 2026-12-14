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

## Resolutions (2026-12-14)

The product owner approved deploying live's SOC 2 release (#259 encrypt-at-rest, #261 RLS M1–M4) before cut-over. The source is live `origin/dev/combined` at `6dfb806`, read through the shared no-checkout clone. The live working copy was never touched. **The final sha waits for the reviewer's confirmation of what prod runs.**

**Migrations:** 0138 `rls_roles` and 0139 `rls_policies` land byte-identical. `parity.mjs --ref 6dfb806` finds 144 live migrations, 0 missing or different, and 1267 files with 0 missing.

**Ruling 40 (row-level security scope → `@ats/db`):** `org-scope`, `org-scoped-client`, `rls-shadow`, `rls-tables` and `link-scope` move into `packages/db/src/server/`. They are exported from `@ats/db/server`, and the old app paths are named re-export shims. `db.ts` wraps the tenant pool in `orgScopedClient` exactly as live does, so every package statement inherits the scope.

| Conflict                                  | Owner | Resolution                                                                                                                                                                                                                              |
| ----------------------------------------- | ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/db/src/server/db.ts`            | Dev 1 | Our `@ats/config` env and `./schema`, plus live's `orgScopedClient` from the moved module.                                                                                                                                              |
| `apps/web/src/lib/auth.middleware.ts`     | Dev 1 | Our `@ats/auth` core imports, plus `linkOrg`, `withOrg` and `withSystem` from `@ats/db/server`. Live's `activeOrgOf` `withSystem` wrap goes into `@ats/auth` core, where `activeOrgOf` lives here. Every middleware wrap is as live.    |
| `apps/web/src/lib/apply.functions.ts`     | Dev 1 | Keep the thin wrappers. Live's `linkScope("job")` middleware is added to both server functions.                                                                                                                                         |
| `apps/web/src/server.ts`                  | Dev 1 | Kept main's thin wrapper (the merge had spliced in live's whole old file). Live's two system-scope paths: `/api/public` and `/api/auth` → `@ats/platform-http` pipeline `isSystemScopePath`; the hosted agent API → `agent-api.server`. |
| `apps/web/package.json`                   | Dev 1 | Our scripts. Live's `rls:gen` is reached through `bun scripts/gen-rls-policies.ts` from the root.                                                                                                                                       |
| `.github/workflows/ci.yml`                | Dev 1 | Live's RLS step (generate --check, coverage, system-scope allow-list, separate `atsiq_rls` DB as `atsiq_app`, `rls-enforce.test`), with our `packages/db/scripts/migrate-pg.mjs`.                                                       |
| `packages/candidates/.../erase.server.ts` | Dev 1 | Import-only hunk: live's `onboardingDocuments` and `deletePrefix` through `@ats/db/server` and `@ats/storage/server` (Dev 2, please confirm).                                                                                           |
| `packages/storage/.../storage.ts`         | Dev 1 | Import-only hunk: live's crypto through `@ats/security/server`. `@ats/storage` declares `@ats/config` and `@ats/security` (Dev 2, please confirm).                                                                                      |

**Live code that reached moved modules:** comms `email-outbox` `withOrg` now comes from `@ats/db/server`. `@ats/db` schema's #259 field encryption imports `@ats/security/server`, and `@ats/db` declares `@ats/security`. Live's new tests `org-scope`, `link-scope` and `rls-enforce` import the schema through `../apps/web/drizzle/schema`.

**Tooling:** `gen-rls-policies.ts` reads `packages/db/src/server/schema.ts` and writes `packages/db/drizzle/rls/*.sql` plus `packages/db/src/server/rls-tables.ts`. `--check` is clean (143 tables), so the output is byte-identical to live's. `check-rls-coverage.ts` reports RLS on for all 144 tenant tables. `check-system-scope.ts` scans `apps/web/src` and `packages/*/src`, and the allow-list is re-keyed to the same 14 calls as live: platform-http pipeline 1, agent-api 1, `@ats/auth` core 1, auth.middleware 1, `@ats/db` link-scope 1, org.functions 3, pool-list 2, queries.functions 2, agents/runtime 1, voice/worker 1.

**Screening-call test:** live's 72ee4f98 widens the assertion to a week instead of pinning the clock, which is not equivalent. Our #141 pin stays, per the test-only divergence note in 60c03b7..0d8455a.

**Same exposure as live (noted, not fixed):** package background loops (distribution boards poll/ingest, knowledge thesaurus, observability slo) have no `withSystem` in live either. Under FORCE RLS they would read no tenant rows.

**depcruise:** 51, WARN_MAX unchanged. **agents:lock:** unchanged.

**Decrypt path (#259; the prod backfill has run, so stored files are ciphertext):** `packages/security/.../crypto.ts` is byte-identical to live and reads the same `SECRET_ENCRYPTION_KEY`. `storage.ts` (putObject/getObject encrypt and decrypt, `encryptStoredObject`, `listAllKeys`, `deletePrefix`), `erase.server.ts` and `scripts/encrypt-at-rest.ts` differ from live only in import specifiers. The encrypted columns in `schema.ts` are line-for-line live's. `scripts/data-at-rest.test.ts` passes (7). The RC check is added to cut-over test plan §C row 13: open an encrypted CV and an encrypted onboarding file from the new prod copy. Row 14 covers RLS.
