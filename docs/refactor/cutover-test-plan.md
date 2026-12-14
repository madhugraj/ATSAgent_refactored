# Cut-over test plan (DRAFT, for review)

**Goal:** the product owner requires rigorous local testing before **one short production deployment** (target
Tue 15 or Wed 16 Dec 2026), run by `phase10-cutover-runbook.md`. Scoring stays the current TypeScript path; the
Python services stay in **shadow** (the Phase 9 switch-over is deferred).
**Written:** 2026-12-10, Dev 3. **Release candidate (RC):** one refactor `main` SHA, frozen for the whole plan.
Every section below runs against that SHA, and each result goes in `evidence/cutover-tests-<RC>.md`.

## 0. Production-data handling rules (product owner, 2026-12-10)

The product owner approved using **one copy of the production DB** for local testing, under these rules. Every
run follows them, and the test report confirms each one:

1. **Source:** the latest dump in `gs://atsiq/backups/`, read-only. **No direct dump from the prod cluster.**
   Checked 2026-12-10: the newest `scouts` dump is `scouts-before-manning-cleanup-20261204-1201.dump`
   (76 MB, 2026-12-04 06:31 UTC, taken before a data cleanup, so it is 6 days old and pre-cleanup). The other
   dumps there are of the old `atsiq` DB and are not used.
2. **One temporary PG16 instance, on a socket only:** production runs PG 16.4 and the shared local server
   (54377) is 14.19, so the restore and migration proof use a **temporary PG16** (`/opt/homebrew/opt/postgresql@16/bin`)
   with its data dir in `/tmp/cutover-pg16`, started with **`listen_addresses=''`** (a Unix socket in that dir, so
   **no TCP port**). It holds one DB, `atsagent_cutover_test`. It is stopped with its own `pg_ctl` and its data dir is
   deleted after each run. Both steps are recorded in the report. Start it only once a **complete** dump exists.
   (The reviewer changed this from "the existing 54377, no new server" on 2026-12-10; the product owner's port rules
   still hold, because no port opens.) The §A suites keep using their own `*_test` DBs on 54377.
3. **Disk first:** abort if free disk is under **2× the dump size** (also counting the restored size). At 76 MB
   against 3.9 GB free, this passes today; it is re-checked every run.
4. **Nothing leaves the laptop:** no data in commits, PRs, CI, logs pasted into messages, or screenshots. Reports
   show **counts, IDs and diffs only**, never names, emails, phone numbers or CV text. The scripts print IDs only.
5. **No outbound side effects:**
   - email, SMS, voice, calendar and webhooks use **stub transports** (`SMTP_URL` unset, so the outbox stays
     queued; no SIP; calendar and webhook senders stubbed);
   - AI is **stubbed** in the gateway (`packages/ai/src/server/ai-stub.ts`): run the app with `AI_STUB=1` and
     `AI_STUB_ACK=local-cutover-test`. The stub answers aiJson / aiResearchJson / aiAgentStep from a fixture that
     the caller's own schema accepts, before any organisation key or fallback. It writes one zero-token `stub` row
     to `ai_usage_events` and nothing to `training_inferences`, and logs `AI STUB ACTIVE` once at start-up. It
     refuses to load with any real provider key in env, inside Kubernetes, or with a non-local `DATABASE_URL`. The
     chart and `deploy-helm.sh` refuse it. **A stubbed score proves the flows run, not that scores match** (§D
     proves the scores);
   - the agent tick **must not contact candidates** (run it with the stub transports, then assert 0 outbound
     sends).
6. **Delete immediately after testing**, and in any case **before cut-over**:
   `dropdb atsagent_cutover_test` and `rm` of the downloaded dump. Record the deletion (time, plus `\l` and
   `ls` showing they are gone) in the test report.

## 0a. Finding: production has NO usable backup (2026-12-10)

The only production (`scouts`) dump in `gs://atsiq/backups/`, `scouts-before-manning-cleanup-20261204-1201.dump`, is
**truncated**: the bucket object itself ends inside `training_inferences` (the download matches its MD5).
136 of 142 tables' data restore; `users`, `user_roles`, `training_settings`, `voice_worker_heartbeat`,
`workflow_api_keys` and `workflow_runs` are missing, so 48 FKs fail. It is unusable for testing **and as a
backup**. With no CNPG backups either (#66 not applied), **production currently has no usable backup.** The copy
restored for this check was deleted at 2026-12-10 17:30:32 UTC (the DB was dropped and confirmed gone; the dump
and logs were removed).

## 0b. Machine rules: ports and disk

**Ports the refactored stack needs (product owner OK required before anything starts):**

| Port     | What                                                                                    | When                         |
| -------- | --------------------------------------------------------------------------------------- | ---------------------------- |
| **9001** | the refactored app (web server, which also serves the cron routes the agent tick calls) | §B, §C                       |
| **9002** | the **live** app at its frozen SHA (built in `/tmp`, never from the live checkout)      | **§D only** (the comparison) |
| 9000     | the product owner's desk dev server: **not ours**, never started, stopped or tested     | never                        |
| 54377    | the **existing** local Postgres (already running): §A suite DBs only                    | §A                           |
| none     | temporary PG16 for the prod copy: **Unix socket only** (`listen_addresses=''`)          | §B, §D                       |

Nothing else listens:

- The Python services run **in-process** (FastAPI `TestClient`).
- The agent tick is `curl` to 9001.
- The voice worker opens a SIP UDP port, so it is **CI only**, with a call stub in §C.
- `scripts/voice.test.ts`, the dev-server boot and the worker boot smoke are **CI only**.
- Before each run, `lsof -iTCP -sTCP:LISTEN` is checked again.

## A. Automated suites and the full gate (RC)

| Check                                                                                                                  | Where                                                             | Pass       |
| ---------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- | ---------- |
| `verify` + `python-services` (lint, types, depcruise ratchet, unit, contract, prettier, Helm checks, image boot proof) | **CI** on the RC                                                  | green      |
| `bun run test` per file against an own `*_test` DB on 54377 (not the cut-over copy)                                    | local; **skip `scripts/voice.test.ts`** (it opens a port; **CI**) | 0 failures |
| `uv run pytest` for `parser`, `matching-ml`, `analytics-ml`, `_template`                                               | local (no ports)                                                  | green      |
| Dev-server boot, worker boot smoke, bundle guard                                                                       | **CI** (they listen)                                              | green      |
| `node scripts/refactor/parity.mjs <live@frozen SHA> --cutover`                                                         | local                                                             | exit 0     |

## B. Local full stack of the refactored app on a production copy

1. **Fetch, verify, restore (rules §0):**
   1. Check the disk against the dump size.
   2. Fetch the **complete** dump to `/tmp/cutover/` (chmod 600). The 4 Dec dump is truncated (§0a), so the source
      is pending: a streamed read-only `pg_dump`, which needs the product owner's OK through the reviewer.
   3. **Verify it before restoring:** `pg_restore -f /dev/null <dump>` must read the **whole** file with exit 0, and
      `pg_restore -l` must list every `TABLE DATA` entry. If either fails, stop: delete it and report.
   4. Start the temporary PG16 (§0.2): `initdb -D /tmp/cutover-pg16`, then `pg_ctl -D /tmp/cutover-pg16 start -o
"-c listen_addresses='' -k /tmp/cutover-pg16"`.
   5. `createdb atsagent_cutover_test` and `pg_restore --no-owner --no-acl` over the socket. Pass: 0 errors.
   6. Record row counts per table (counts only).
2. **Migrations on real data:** run `packages/db/scripts/migrate-pg.mjs` against the copy. Record the newest
   `pg_migrations` row before and after, the time taken, and any lock waits. **Pass:** all pending migrations apply
   with 0 errors, and the app boots on the result.
3. **Start (port 9001 only):** `.output/server/index.mjs` from `bun run build`, with `PORT=9001` and
   `DATABASE_URL` pointing at `atsagent_cutover_test` over the PG16 socket (`?host=/tmp/cutover-pg16`). Use local `.env.local` values. **Never production secrets:** AI keys are
   your own dev key, and SMTP goes to a sink (`SMTP_URL=` unset, so the outbox stays queued).
4. **Agent tick:** `scripts/local-agent-tick.sh <checkout> 9001` drives the tick and the outbox by hand. This
   matches the 4 production CronJobs.
5. **Voice worker:** it opens a SIP UDP port (`SIP_PORT`), so it does **not** run locally. The local stand-in is
   the voice call **stub** in §C (the call path down to the SIP line, faked). The real boot is covered by the
   **CI** worker smoke and by the image boot proof.
6. **Python services:** in shadow, they are fed through `TestClient` with the same requests the app's shadow
   clients send (captured from the §C run). Diff rates are logged (numbers only), with no network.

## C. Scripted end-to-end walk of every hiring flow (refactored app on 9001)

One Playwright script, `scripts/cutover/e2e-flows.ts`, using the installed Chrome. It runs two tenants
(`Demo Corp` and `Yavar Technologies`) and checks each step against the DB:

| #   | Flow                                              | The script asserts                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| --- | ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Requisition created and approved                  | row + status, approver notified (outbox row)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| 2   | JD import (paste and file)                        | parsed JD fields, role published                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 3   | Sourcing / CV intake (upload, careers page, bulk) | candidate rows, CV stored in the MinIO stand-in (local disk), parse result                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 4   | Screening                                         | TS score present, Python shadow diff logged, screening questions                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 5   | Shortlist                                         | ordering equals the TS score order, pipeline view counts                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| 6   | Interview scheduling                              | slot booked, calendar invite in outbox, **voice call stub**: call record created, transcript fixture attached                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 7   | Offer                                             | offer created, approval, sent (outbox), expiry handled by the tick                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 8   | Onboarding                                        | onboarding tasks created on accept                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 9   | Mailbox inbound                                   | inbox-sync with a fixture mailbox (no M365 call): a CV mail turns into a candidate and is scored                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 10  | Agents                                            | `agent-tick` runs, SLA warnings appear, the answer window closes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 11  | RBAC / tenant isolation                           | each role sees only what it should; tenant A can **never** read tenant B (every list and detail API, 403/404)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 12  | Public endpoints and rate limits                  | careers apply, public job pages, `/api/public/*` without a secret is refused, the rate limit trips at its threshold                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 13  | Encrypted files at rest (live #259)               | on the **new** prod copy, taken after the 2026-12-13 encrypt-at-rest backfill (1,629 files), the refactored app opens one encrypted CV and one encrypted onboarding document. The stored object starts with the encrypted header (`isEncryptedObject`) and the download is the plaintext file (a PDF/DOCX that opens). An encrypted onboarding-declaration field reads back as plaintext. The app runs with the **same** `SECRET_ENCRYPTION_KEY` as live (`crypto.ts` is byte-identical to live; no other key is configured).                                                                                                                                                                                                                                                                                                                                                     |
| 14  | Row-level security (live #261)                    | **Prod state (reviewer, 2026-12-14):** schema at 0139 (RLS enabled, not forced). **No `atsiq_*` roles exist** (the scouts user lacks CREATEROLE, so 0138 only raised its notice), and the app connects as the table owner. Expect on the prod copy: `atsiq_app`, `atsiq_system` and `atsiq_readonly` are **absent**, 0138 and 0139 are recorded as applied, and `check-rls-coverage.ts` reports RLS on for every tenant table. Run the refactored app on the **built** output (`node .output/server/index.mjs`, not dev) as the owner, as prod does: every §C flow works unchanged, `/api/public/*`, sign-in and the hosted agent API work (system scope), and the `@ats/db` load-once guard did not throw at boot. Tenant isolation as `atsiq_app` is proven in CI (`rls-enforce.test`), not on the copy, until an admin creates the roles. Never create roles on the prod copy. |

**Pass:** all 14 green on both tenants, 0 console errors, and 0 server 5xx in the log.

## D. Live vs refactored on the same copy (read-only diff)

- The **live** app at its frozen SHA runs on **9002**; the **refactored** RC runs on **9001**. Both point at the
  same restored DB (§B) with the same safety env: a throwaway `SECRET_ENCRYPTION_KEY`, no SMTP / Microsoft OAuth / SIP,
  `AGENT_INLINE_KICK=0`. Check 9002 is free first, record both PIDs, and stop both by PID after each run.
- `scripts/cutover/compare.ts` signs in as the same users on both and replays a fixed list of **GET-only**
  requests: candidate scores, shortlists, pipeline views, role and requisition lists, the reports dashboards, and
  search. It diffs the JSON after normalising (ids sorted, timestamps dropped).
- **Pass:** scores are **identical** (same TS scoring code); shortlists and pipeline views are identical. Every
  other difference is listed and explained (an intended refactor change, or a bug to fix before cut-over).
- Order matters: run §D **before** §B.3 migrations if live can't read the migrated schema. Restore, compare,
  migrate, then §C.

## E. Helm render, diff against prod, adoption dry run (read-only)

1. `helm template` with `values-prod.yaml` at the RC, compared with `helm -n ats-agent-prod get manifest
ats-agent`. Every difference is explained (expected: the image, the hook, the 4 CronJobs, MinIO).
2. `scripts/deploy-helm.sh --sha <RC>` (the default dry run, exit 3): the guards and the rendered diff.
3. **Adoption dry run without adopting:** `helm upgrade … --dry-run=server` **today** must fail with "cannot be
   imported" for exactly the 7 objects in §0b. That proves the STOP rule fires. After adoption in the window, it
   must succeed.
4. `helm diff upgrade` (plugin) lists the 7 as "has been added". That is the before-state the runbook expects to
   become "has changed" after adoption.

## F. Clean-up after every run (rules §0.6)

`pg_ctl -D /tmp/cutover-pg16 stop`; delete `/tmp/cutover-pg16` and the dump; stop both apps **by PID**; `lsof -iTCP -sTCP:LISTEN` shows nothing of ours. Record the time and the proof (`\l`, `ls`) in the report. **Final deletion before cut-over** is a gate
in runbook §3.

## G. Approvals

1. ✅ Product owner (2026-12-10): a copy of the production DB for local testing, under §0's rules.
2. ⏳ **Product owner, through the reviewer:** ports **9001** and **9002** (§0b; 9002 approved 2026-12-11). Nothing starts until then.
3. ⏳ Product owner (the reviewer is asking): a fresh copy for the Mon 14 final rehearsal. The PO's §0.1 rule says the source is `gs://atsiq/backups/` only, not a dump from the cluster, so a streamed read-only `pg_dump` needs that rule changed explicitly.
4. Not needed: anonymisation. The PO approved a real copy under §0's rules.

## H. Order and timing

| Day                | Work                                                                       |
| ------------------ | -------------------------------------------------------------------------- |
| Thu 10 – Fri 11    | Write `e2e-flows.ts`, `compare.ts`; §A on the current main                 |
| Mon 14             | RC frozen; §A, §E; §B + §D + §C on the copy (after the PO approvals in §G) |
| Tue 15 (or Wed 16) | Re-run §A and §E on the RC if anything changed; cut-over per the runbook   |
