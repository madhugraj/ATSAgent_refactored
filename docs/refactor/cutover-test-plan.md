# Cut-over test plan (DRAFT, for review)

**Goal:** the product owner requires rigorous local testing before **one short production deployment** (target
Tue 15 or Wed 16 Dec 2026), run by `phase10-cutover-runbook.md`. Scoring stays the current TypeScript path; the
Python services stay in **shadow** (the Phase 9 switch-over is deferred).
**Written:** 2026-12-10, Dev 3. **Release candidate (RC):** one refactor `main` SHA, frozen for the whole plan.
Every section below runs against that SHA, and each result goes in `evidence/cutover-tests-<RC>.md`.

## 0. Machine rules (read before running anything)

| Constraint                                                     | How this plan meets it                                                                                                                                                                                                                                                                                   |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Only ports **9000 and 9001** may listen (product owner's rule) | Refactored app on **9001**; the live app (for §D only) on **9000**. Postgres on a **Unix socket only** (`listen_addresses=''`), so no TCP port. Python services run **in-process** (FastAPI `TestClient`), not on a port. Anything else that would listen runs **in CI only** and is marked **CI** below |
| No Docker; about **3.9 GB** disk free                          | One Postgres instance in `/tmp/cutover-pg` (not the shared dev DB on 54377). It is deleted after every run (§F). The DB copy size is checked **before** restoring (§B.1); if the copy plus indexes needs more than about 2.5 GB, stop and ask                                                            |
| One Postgres instance                                          | Live and refactored share the **same** restored copy in §D, using read-only requests, with agent ticks and outboxes off during §D                                                                                                                                                                        |
| Every listening port needs the reviewer's OK                   | **The ports to approve are listed in §G**                                                                                                                                                                                                                                                                |

## A. Automated suites and the full gate (RC)

| Check                                                                                                                  | Where                                                             | Pass       |
| ---------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- | ---------- |
| `verify` + `python-services` (lint, types, depcruise ratchet, unit, contract, prettier, Helm checks, image boot proof) | **CI** on the RC                                                  | green      |
| `bun run test` per file against the own socket DB (`DATABASE_URL=postgresql:///cutover_test?host=/tmp/cutover-pg`)     | local; **skip `scripts/voice.test.ts`** (it opens a port; **CI**) | 0 failures |
| `uv run pytest` for `parser`, `matching-ml`, `analytics-ml`, `_template`                                               | local (no ports)                                                  | green      |
| Dev-server boot, worker boot smoke, bundle guard                                                                       | **CI** (they listen)                                              | green      |
| `node scripts/refactor/parity.mjs <live@frozen SHA> --cutover`                                                         | local                                                             | exit 0     |

## B. Local full stack of the refactored app on a production copy

1. **Size check (read-only):** `pg_database_size('scouts')` from the CNPG primary, using a read-only `psql`. That
   `kubectl exec` is a production read, so **the product owner approves it first**.
2. **The copy, 🔒 PO decision (production data contains candidate PII):** there is **no prod backup** today
   (inventory §0b; #66 is not applied). Options:
   - **B2a (recommended):** once #66 is applied, restore the newest base backup + WAL with `barman-cloud-restore`
     into `/tmp/cutover-pg`. It is a real backup, so the drill proves #66 too.
   - **B2b:** `pg_dump -Fc` over `kubectl port-forward` **is not allowed** (it opens a local port). Instead run
     `kubectl exec … pg_dump -Fc scouts > /tmp/scouts.dump` (a streamed copy, no port), then `pg_restore`.
   - Either way the copy lives only in `/tmp`, is **never** committed, and is deleted in §F the same day. The
     product owner decides whether a laptop may hold the PII, or whether the copy must be anonymised first
     (`scripts/refactor/anonymise.sql`, to be written: hash names, emails and phone numbers, blank CV text).
3. **Migrations on real data:** run `packages/db/scripts/migrate-pg.mjs` against the copy. Record the newest
   `pg_migrations` row before and after, the time taken, and any lock waits. **Pass:** all pending migrations apply
   with 0 errors, and the app boots on the result.
4. **Start (port 9001 only):** `.output/server/index.mjs` from `bun run build`, with `PORT=9001` and
   `DATABASE_URL` pointing at the socket. Use local `.env.local` values. **Never production secrets:** AI keys are
   your own dev key, and SMTP goes to a sink (`SMTP_URL=` unset, so the outbox stays queued).
5. **Agent tick:** `scripts/local-agent-tick.sh <checkout> 9001` drives the tick and the outbox by hand. This
   matches the 4 production CronJobs.
6. **Voice worker:** it opens a SIP UDP port (`SIP_PORT`), so it does **not** run locally. The local stand-in is
   the voice call **stub** in §C (the call path down to the SIP line, faked). The real boot is covered by the
   **CI** worker smoke and by the image boot proof.
7. **Python services:** in shadow, they are fed through `TestClient` with the same requests the app's shadow
   clients send (captured from the §C run). Diff rates are logged (numbers only), with no network.

## C. Scripted end-to-end walk of every hiring flow (refactored app on 9001)

One Playwright script, `scripts/cutover/e2e-flows.ts`, using the installed Chrome. It runs two tenants
(`Demo Corp` and `Yavar Technologies`) and checks each step against the DB:

| #   | Flow                                              | The script asserts                                                                                                  |
| --- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| 1   | Requisition created and approved                  | row + status, approver notified (outbox row)                                                                        |
| 2   | JD import (paste and file)                        | parsed JD fields, role published                                                                                    |
| 3   | Sourcing / CV intake (upload, careers page, bulk) | candidate rows, CV stored in the MinIO stand-in (local disk), parse result                                          |
| 4   | Screening                                         | TS score present, Python shadow diff logged, screening questions                                                    |
| 5   | Shortlist                                         | ordering equals the TS score order, pipeline view counts                                                            |
| 6   | Interview scheduling                              | slot booked, calendar invite in outbox, **voice call stub**: call record created, transcript fixture attached       |
| 7   | Offer                                             | offer created, approval, sent (outbox), expiry handled by the tick                                                  |
| 8   | Onboarding                                        | onboarding tasks created on accept                                                                                  |
| 9   | Mailbox inbound                                   | inbox-sync with a fixture mailbox (no M365 call): a CV mail turns into a candidate and is scored                    |
| 10  | Agents                                            | `agent-tick` runs, SLA warnings appear, the answer window closes                                                    |
| 11  | RBAC / tenant isolation                           | each role sees only what it should; tenant A can **never** read tenant B (every list and detail API, 403/404)       |
| 12  | Public endpoints and rate limits                  | careers apply, public job pages, `/api/public/*` without a secret is refused, the rate limit trips at its threshold |

**Pass:** all 12 green on both tenants, 0 console errors, and 0 server 5xx in the log.

## D. Live vs refactored on the same copy (read-only diff)

- The **live** app at its frozen SHA runs on **9000**; the **refactored** RC runs on **9001**. Both point at the
  same restored DB (§B), with ticks off and SMTP unset.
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

## F. Clean-up after every run

`pg_ctl -D /tmp/cutover-pg stop && rm -rf /tmp/cutover-pg /tmp/scouts.dump`, kill both apps, and check
`lsof -iTCP -sTCP:LISTEN` shows nothing on our side. Then `df -h /` returns to its starting value.

## G. Approvals needed before running

1. **Reviewer:** ports **9000** (the live app, §D only) and **9001** (the refactored app). No others: Postgres is
   on a Unix socket, Python is in-process, and the voice worker, dev server and port tests are CI-only.
2. **🔒 PO:** the read-only size check (§B.1); whether a production copy (PII) may be on this laptop, and in
   which form (§B.2: real backup or `pg_dump`, anonymised or not).
3. **🔒 PO:** applying #66 first (makes §B.2a possible and gives cut-over its fresh backup).

## H. Order and timing

| Day                | Work                                                                        |
| ------------------ | --------------------------------------------------------------------------- |
| Thu 10 – Fri 11    | Write `e2e-flows.ts`, `compare.ts`, `anonymise.sql`; §A on the current main |
| Mon 14             | RC frozen; §A, §E; §B + §D + §C on the copy (after the PO approvals in §G)  |
| Tue 15 (or Wed 16) | Re-run §A and §E on the RC if anything changed; cut-over per the runbook    |
