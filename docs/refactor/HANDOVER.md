# Refactor cut-over: handover (2026-12-21)

For the developer taking over the move of production from the live repo (`madhugraj/ATSAgent`) to the refactored
monorepo (`madhugraj/ATSAgent_refactored`). The cut-over is **paused**. Nothing in this file needs doing urgently.

## 1. Where things stand

|                                | State                                                                                                                                                                                                                                                           |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Production**                 | Runs the **live repo**, image `6682d3f` (dev/combined, deployed 2026-12-21, Helm revision 114). The refactored code has **never** been deployed.                                                                                                                |
| **Live repo** (`dev/combined`) | Tip `3cedd24`. The 14 Dec freeze ended: **91 commits** since the last sync point `6dfb806`, including migrations **0140–0144** (scoring claim, match score cache, score override, shortlist hold, search readings) and the customer and tester fixes #283–#293. |
| **Refactored repo** (`main`)   | Tip `0af72df`. Phases 1–8 complete; Phase 9c (Python services) merged in #173. Synced from live only up to `6dfb806` (`docs/refactor/SOURCE_SHA`).                                                                                                              |
| **Planned cut-over**           | Was Tue 15 Dec at `bf761e5`. It did not happen: the cluster permissions it needed were not in place, then live kept shipping.                                                                                                                                   |

**So the refactored repo is now about a week behind production.** It must be re-synced before any cut-over.

## 2. Blockers to fix first

1. **Migration number clash.** Live has used 0140–0144. Open refactored PRs had claimed the same numbers:
   #157 (0140), #158 (0141) and the DPDP branch `feat/dpdp-build` (0142–0144). Those must be renumbered to
   0145+ **after** the sync brings live's 0140–0144 in. Never reuse a number production has applied.
2. **Re-sync live → refactored.** Use the sync tool (`docs/refactor/sync-reports/`, `docs/refactor/sync-exclusions.txt`).
   Bring `6dfb806..3cedd24` (or the newest live tip) into the package layout, open one sync PR, and update
   `SOURCE_SHA`. Check each new live file lands in its owning `@ats/*` package (`01-module-boundary-map.md`), and keep
   depcruise at or under its warning cap.
3. **Agree a freeze with the team.** Every cut-over attempt so far failed because live kept merging. Freeze
   `dev/combined` from the sync until the cut-over is done, with the product owner's agreement.
4. **Cluster permissions.** Confirm with `kubectl auth can-i` before the day that the deployer can manage
   cert-manager certificates and CNPG clusters/backups and use the restore-check namespace, and that the backup
   service accounts can write to the backup bucket. (The 21 Dec deploy succeeded, so some of this may now be fixed:
   re-check rather than assume.)

## 3. The cut-over plan (unchanged in shape)

Full detail: `docs/refactor/phase10-cutover-runbook.md`, `docs/refactor/cutover-test-plan.md`,
`docs/refactor/phase8-helm-deploy-plan.md`.

1. **Sync and freeze** (§2 steps 2–3). Main's CI green on the sync commit → that commit is the **deploy SHA**.
2. **Parity check:** `bun scripts/check-platform-parity.mjs --cutover` against the frozen live tip. Expect 0 missing
   routes/files, migrations matching production with none pending.
3. **Release-candidate test on a fresh prod copy, locally.** Rules: read-only export from the database standby;
   local Postgres only; nothing leaves the laptop; outbound mail, SMS and AI turned off; reports show counts and IDs,
   never personal data; delete the copy afterwards and record it. Run the `cutover-test-plan.md` checks (last
   result: 31/0/0 plus CV upload 12/0 on 14 Dec) including decrypting a real encrypted CV.
4. **Production checks:** migration guard against prod (`ok:` line, 0 pending); compare Helm values with the
   running release.
5. **Backups:** take and verify a database backup and a file-storage copy; do a test restore in the restore-check
   namespace.
6. **Deploy** in a short agreed window: build the image from the exact deploy SHA; `helm upgrade` using the prod
   values file; run the migrate Job manually (the hook is off in prod). Record the previous revision as the rollback
   target.
7. **Smoke test** the runbook's list (login, requisitions, CV upload and parse, matching, offers, mail outbox, agents).
8. **Rollback** if anything fails: `helm rollback` to the recorded revision. The refactor adds no migrations of its own,
   so rollback needs no database change. Keep it that way: no new migrations in the cut-over release.
9. **Align:** local, git and the cluster all on the same SHA; write the three SHAs down.

Every production step needs the product owner's explicit OK, step by step.

## 4. After the cut-over (in this order)

1. **Pending refactored PRs**, renumbered (§2.1): #157 careers inbox, #158 multi-role invites, then the DPDP branch
   (rights requests and retention purge; set the real legal-version date).
2. **#160 offer revoke/reissue:** code-reviewed and sound; needs an in-app test (revoke + reissue, revoke + withdraw,
   old link refused, notice queued) before merge.
3. **Database role switch to `atsiq_app`** (row-level security enforced by Postgres), at least one day after the cut-over:
   run the shadow detector first; steps in the appRole section of the runbook and `docs/security/rls-cutover.md`.
4. **Phase 9c, Python services:** plan in `docs/refactor/phase9c-switchover-plan.md`. Open PRs #165, #166, #168.
   Services go to `shadow` first, then `on` per service after a week of clean diffs.
5. **Audit-log backfill** for manual production data changes made on 14 Dec (details held by the product owner, not in
   this repo).
6. Smaller items: issue #156 (desk performance), #132 (interview cores, on hold), #172 (dependency bump), #73 (old plan
   doc; close if superseded).

## 5. Rules that must not slip

- `AGENTS.md` security invariants apply in both repos: `requireOrg` + explicit `orgId` predicates, `safeFetch`,
  `untrusted()` + zod for AI, `writeAudit` for privileged actions, `encryptSecret` for credentials, every AI call
  through the gateway with a feature slug, no AI vendor names to the client.
- **The refactored repo is public:** no project IDs, cluster or bucket names, account emails, security findings or
  real data in commits, PRs or tests.
- **No direct production data changes** without the product owner's OK; prefer in-app actions so `audit_log` records
  them.
- Never merge a red PR. PRs touching an invariant need a reviewer's verdict.
- Turn off outbound mail (blank `SMTP_URL`, Microsoft OAuth vars) on any local server running against a prod copy.
- The database operator is scaled down nights (21:00–08:00 IST) and weekends; Helm upgrades fail then.

## 6. Where to read

| Topic                | File (refactored repo)                                                           |
| -------------------- | -------------------------------------------------------------------------------- |
| Team brief and rules | `docs/refactor/00-TEAM-BRIEF.md`                                                 |
| Package layout       | `docs/refactor/01-module-boundary-map.md`                                        |
| Phase plan           | `docs/refactor/02-implementation-plan.md`                                        |
| History and reviews  | `docs/refactor/phase-log.md`, `docs/refactor/reviews/`                           |
| Cut-over             | `docs/refactor/phase10-cutover-runbook.md`, `docs/refactor/cutover-test-plan.md` |
| Deploy               | `docs/refactor/phase8-helm-deploy-plan.md`, `infra/helm/ats-agent/`              |
| Row-level security   | `docs/security/rls-design.md`, `docs/security/rls-cutover.md`                    |
| Python services      | `docs/refactor/phase9c-switchover-plan.md`, `services/*/README.md`               |
