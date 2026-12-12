# Cut-over tests: release-candidate evidence (main a536a62, 12–13 Dec 2026)

**Owner:** Dev 3. **Reviewer:** the "Monorepo split" session. **For:** the product owner's go/no-go on the
Tuesday 15 Dec cut-over (runbook `phase10-cutover-runbook.md`, run sheet `cutover-runsheet-2026-12-15.md`).

Counts, gates and deletion records only. Nothing here holds a name, email, phone number, CV text, credential,
or an ID from production data.

## Data handling (PO rules, applied to every run)

| Rule                                                | How it was met                                                                                                                                        |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Read-only on the cluster, except the approved execs | One `pg_dump` exec on the **standby** (10 Dec) and one `psql` exec per prod check 1. Two extra read-only actions on 12 Dec were reported and accepted |
| Nothing leaves the laptop                           | The copy, the dump and the app logs stayed in `/tmp` (mode 600/700). No data in commits, PRs, messages or CI                                          |
| Temp PG16 on a Unix socket only                     | `listen_addresses=''`, socket `/tmp/cutover-pg16`; the walk scripts refuse any DB that isn't that socket-only copy                                    |
| Plaintext credentials blanked                       | 1 `integration_credentials` row (OAuth tokens) blanked on each restore; the encryption key on the test app is random, so nothing decrypts             |
| No outbound side effects                            | No SMTP/Graph/SIP configured; the mailer refuses reserved test domains; no outbox worker running; AI stubbed (`AI_STUB`, #134)                        |
| Port 9000 untouched                                 | The refactored app ran on 9001, the live app on 9002 (§D only); processes stopped by PID                                                              |

## Gates

| Gate                                     | Result                                                                                                                                                                                                                                                          |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Fresh restore                            | Existing standby export `20261210T173846Z` (no new export) restored into a new `atsagent_cutover_test`: `pg_restore` **0 errors**                                                                                                                               |
| Migrations                               | The refactored `migrate-pg.mjs`: `--check` passed (7 pending, not ahead), then applied **0131–0137** → `pg_migrations` = **148** (= prod)                                                                                                                       |
| **Prod check 1** (DB not ahead of image) | Standby `pg_migrations` → `migration-guard.mjs` at a536a62: **`ok: 148 applied, none unknown; 0 pending in this checkout`** (exit 0)                                                                                                                            |
| **Prod check 2** (release diff)          | `helm get manifest` rev 98 (13 objects, 0 Secrets) vs the refactored prod render: 9 same, 3 image-only, **7 expected pre-adoption adds, all on the adoption list** (MinIO PVC/Svc/Deploy, 4 CronJobs), 0 removes. To be recomputed against rev 106 after Monday |
| §C walk (tenant b, AI stub)              | **30 pass / 1 fail / 0 skip** — the one fail is the ruled exception below                                                                                                                                                                                       |
| §C addendum 13 (upload link, live #253)  | **12 pass / 0 fail**                                                                                                                                                                                                                                            |
| §D live vs refactored (11 Dec)           | 76/78 identical; the 2 differences were identical errors on both sides → all equal after the error-equality rule; **0 strict failures**                                                                                                                         |
| §E chart                                 | `helm lint` clean; the refactored prod render matches all 13 live objects; 10 refactor-only objects, all expected                                                                                                                                               |
| AI ledger (RC run)                       | Stub rows 0 → 23; **real-provider rows 24,776 unchanged**; `training_inferences` 4,037 unchanged                                                                                                                                                                |
| Outbound (RC run)                        | Outbox `sent` = 11, all to reserved test domains (11 "not sent: reserved test address" log lines); **0 transport log lines**; 0 calls dialled                                                                                                                   |

### The one §C failure: explained exception (reviewer ruling (a), kept strict)

`outbound: no email sent: +2`. Two `panel_mobile_ask` rows went to `.local` addresses of **existing** panel members
in the prod copy (not test-created people). The mailer refused them as reserved test addresses, and there is no
transport. The check stays strict and is recorded as an exception, because it shows the walk messages real
people's records: the reason transports stay off in every local run.

### Scoring

The two scoring failures from the earlier RC runs (leftovers from repeated walks on one copy) did **not** recur
on the fresh restore: 45 scores persisted, the shortlist decision has 45 rows. The RUN stamp in the walk's
requisition title (#143) stops repeated runs colliding.

### Upload link (§C 13) — what it does NOT cover

HR creates the link; the public `/documents/$token` page answers 200; consent, declarations, one generated file per
required slot (a tiny PNG and a one-line PDF), HR verification, submit, and HR sees "submitted". Unknown, expired and
superseded tokens are refused.

**The automatic document checks were NOT exercised.** With the AI stub, a synthetic file can't pass them (the photo
check reads "stub"), so HR verified the files by hand, the app's own path when checks fail. The first real
candidate upload in production must be watched (run sheet §8).

## History (for context)

| Run                              | Result            | Note                                                      |
| -------------------------------- | ----------------- | --------------------------------------------------------- |
| Run 7, tenant b, no AI           | 23 / 2 / 2        | AI steps fail or skip without a model                     |
| Stub runs (11 Dec)               | 25/3 → 31/31      | the last with a local fix for the dropped-boot bug (#135) |
| Clean build, main 2e26561 + #134 | 30 / 1 / 0        | the `.local` exception first seen                         |
| RC on 2094cb5 (old copy)         | 14/2, then 23/2/1 | leftovers from earlier runs on the same copy              |
| **RC on a536a62, fresh restore** | **30 / 1 / 0**    | this report                                               |

## Findings

Operational findings held privately by the reviewer and PO.

## Deletions

| When (UTC)          | What                                                                                                   |
| ------------------- | ------------------------------------------------------------------------------------------------------ |
| 2026-12-11 11:50    | `/tmp/cutover-live` (the live app build copy used for §D)                                              |
| 2026-12-12 10:09    | `/tmp/prodman.jnva` (redacted rev 98 manifest, 0 Secrets; render; chart copy), by the reviewer session |
| 2026-12-12 10:11    | `/tmp/vals.*` (helm values of rev 98 and 105, never printed)                                           |
| 2026-12-12 19:01    | the previous local copy (`dropdb atsagent_cutover_test`) before the fresh restore                      |
| 2026-12-12 19:20:56 | stopped the refactored test app on 9001 (by PID)                                                       |
| 2026-12-12 19:20:57 | stopped the temp PG16 (`pg_ctl stop`)                                                                  |
| 2026-12-12 19:20:57 | deleted `/tmp/cutover-pg16` (the restored prod copy)                                                   |
| 2026-12-12 19:20:58 | deleted the prod export (`scouts-standby-20261210T173846Z.dump`)                                       |
| 2026-12-12 19:20:58 | deleted the prod migration name lists                                                                  |
| 2026-12-12 19:20:58 | deleted the app logs (9001, 9002)                                                                      |
| 2026-12-12 19:21:01 | deleted the test checkout (build and synthetic upload files)                                           |
| 2026-12-12 (after)  | deleted the remaining prod-derived local outputs (walk and §D compare outputs, build logs)             |
