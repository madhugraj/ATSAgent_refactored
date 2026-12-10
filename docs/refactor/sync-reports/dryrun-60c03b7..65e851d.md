# Sync dry run 60c03b7 → 65e851d (2026-12-10, Dev 1)

**Not applied.** This is a dry run ahead of the 2026-12-12 sync. Live `origin/main` =
`65e851d7` (checked against the remote with `git ls-remote`, with no fetch into the
read-only live repo). There are 4 commits, all from live PR #227, which reads the careers
mailbox straight from Microsoft 365.

Command: `node scripts/refactor/sync.mjs --live ../ATSAgent --dry-run`. Dry runs now print
the whole report; before this branch they printed only the summary table.

| result                               | count |
| ------------------------------------ | ----- |
| changed paths                        | 20    |
| applied (fast-forward / 3-way clean) | 14    |
| new files placed                     | 5     |
| conflicts                            | 1     |
| unresolved / excluded / deleted      | 0     |

## The one conflict (mechanical, Dev 1)

`apps/web/src/lib/local-inbox.server.ts` ← live `src/lib/local-inbox.server.ts`, 1 hunk.

- **Live:** splits `receiveMail` so the new M365 poller can file a mail for a known
  organisation: `export async function fileMailForOrg(orgId, mail)`. The point is that a
  forwarded or Bcc'd application is never filed under another tenant.
- **Ours:** recipient-to-org resolution already lives in `@ats/comms` (ruling 4, the
  `onInboundMail` registry). The app side is `localInboxHandler(mail: ResolvedInbound)`,
  which already takes a resolved `orgId`.
- **Resolution:** keep our side. Add a small app-side `fileMailForOrg(orgId, mail)` that
  builds a `ResolvedInbound` and calls `localInboxHandler`. Comms already exports
  `displayName` for the sender; the attachments come from the mail, and `addresses` from
  the To header. There's no logic change: same tenant guarantee, same import path.

## New files

| Placed at                                                          | Domain   | Note                                                                                                                                                                                                                                                                                   |
| ------------------------------------------------------------------ | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/db/drizzle/pg-migrations/0129_m365_careers_mailbox.sql`  | db       | Data only: inserts an `m365_mailbox` row into `source_integrations` per active org. No new table, so the owners check still passes (158 tables). The number follows live; live has no 0127 either.                                                                                     |
| `apps/web/src/lib/m365-mailbox.server.ts`                          | UNMAPPED | Imports `@db/schema`, `../server/db`, `../server/env`, `./oauth-state`, `./local-inbox.server`. App-side is legal (no package → app edge). **Owner needed:** it's an inbound-mail transport, so the target is `@ats/comms` (or integrations). Add a `domains.mjs` row before the sync. |
| `scripts/m365-mailbox.test.ts`, `scripts/m365-mailbox-e2e.test.ts` | UNMAPPED | Tests for the above. The e2e brings its own Microsoft app placeholders (live d655ee9), so CI needs no secrets.                                                                                                                                                                         |
| `apps/web/infra/k8s/cronjobs.yaml`                                 | UNMAPPED | Live schedules `inbox-sync` on GKE. **Dev 3:** Phase 8 moved deployment to `infra/helm/`. Decide whether this lands as a Helm CronJob template or is excluded (`sync-exclusions.txt`); the sync should not create `apps/web/infra/k8s/`.                                               |

## Applied cleanly (14)

There are 3-way merges into moved files: `packages/integrations/src/server/meetings-oauth.server.ts`,
`packages/auth/src/server/oauth-state.ts`, `packages/org/src/server/integration-seeds.server.ts`
and `apps/web/src/lib/integrations{,-oauth}.functions.ts` / `integrations.server.ts`. The rest
are docs, the user manual, `routes/integrations.tsx` and `routes/api/public/inbox-sync.ts`.

## Before 2026-12-12

1. Add a domain row for `m365-mailbox` (proposal: comms) and decide `infra/k8s/cronjobs.yaml`
   with Dev 3.
2. On the day: run the sync on a fresh branch, apply the `fileMailForOrg` resolution above,
   run the full gate in CI, then the usual "review sync".
3. Check depcruise and the alias ratchet after applying. The new module is app-side, so it's
   not expected to move either count, but it imports `local-inbox`, which comms reaches
   through the registry.
