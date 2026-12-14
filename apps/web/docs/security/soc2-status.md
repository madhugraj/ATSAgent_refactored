# Security, privacy and data storage: SOC 2 status

**One place for the whole picture.** Other documents hold the detail
(SECURITY.md, docs/security/rls-design.md, rls-cutover.md); this page says
what is protected, what is proven, what is still open, and who owns it.
Update it in the same change as any control.

Last checked: 2026-12-14. Prod runs code `dfe66c7`; its database is at migration **0139** (RLS
policies present, not yet enforced). Live `dev/combined` is frozen at `6dfb806`; this repo
(ATSAgent_refactored) carries that code and becomes prod at the cut-over (§8).

SOC 2 is an audit by an independent CPA firm, not something software can
claim on its own. This page tracks readiness for the Security, Confidentiality
and Privacy criteria. "Done" means built and tested; "In prod" means live.

## 1. Data at rest

| Control                                                                                          | Status                                                                                             | Evidence                                                   |
| ------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| Stored credentials (OAuth, SMTP, AI keys) encrypted, AES-256-GCM                                 | In prod                                                                                            | `src/server/crypto.ts` `encryptSecret`                     |
| Stored files (CVs, documents, recordings) encrypted, AES-256-GCM                                 | In prod (#259); one-time backfill `scripts/encrypt-at-rest.ts` being run by the onboarding session | `src/server/storage.ts`                                    |
| Sensitive onboarding fields (extracted text, declarations, pay, experience, education) encrypted | In prod (#259)                                                                                     | encrypted column types in `drizzle/schema.ts`              |
| Keys derived per use (HKDF) from `SECRET_ENCRYPTION_KEY`, held in the Kubernetes secret          | In prod                                                                                            | `src/server/crypto.ts`                                     |
| Database disks                                                                                   | Google persistent disks (encrypted by Google by default)                                           | —                                                          |
| Laptop disk (local copies)                                                                       | FileVault on                                                                                       | `fdesetup status`                                          |
| Candidate privacy requests, consent withdrawal and automatic retention                           | Built locally (migrations 0140–0142); ships with the refactor cut-over                             | `src/lib/privacy.server.ts`, `src/lib/retention.server.ts` |

## 2. Tenant isolation (who can see which organisation's data)

| Control                                                                                                     | Status                                                                    | Evidence                                                                              |
| ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Every tenant query filters on `org_id` in app code                                                          | In prod                                                                   | AGENTS.md invariant, `src/lib/auth.middleware.ts`                                     |
| Postgres row-level security on 143 tenant tables + pool shares                                              | **Policies in prod DB** (0139, 2026-12-14), not enforced until the switch | migration 0139, `scripts/rls-enforce.test.ts`, live runs on 2026-12-12 and 2026-12-13 |
| App connects as `atsiq_app` (filtered); migrations and cross-org jobs as owner                              | **Not in prod**: the cutover step in the deploy plan below                | `docs/security/rls-cutover.md`                                                        |
| Public links, agent runs, outbox email scoped to one organisation                                           | Code ships at the cut-over (§8)                                           | `src/server/link-scope.ts`                                                            |
| CI blocks new tenant tables without RLS, and new cross-org code                                             | Done; must run in this repo's CI with paths updated (§8)                  | `scripts/check-rls-coverage.ts`, `scripts/check-system-scope.ts`                      |
| Remaining cron jobs (CV processing, syncs, distribution, screening prep, boards, inbox) narrowed to one org | Open: follow-up                                                           | rls-design.md §2b                                                                     |

## 3. Access, accounts and audit

| Control                                                             | Status                                                                                                               | Evidence              |
| ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | --------------------- |
| Sessions in the database, Secure/HttpOnly cookies, scrypt passwords | In prod                                                                                                              | SECURITY.md           |
| Step-up re-authentication for offer release and bulk reject         | In prod                                                                                                              | SECURITY.md           |
| Privileged actions written to `audit_log`                           | In prod                                                                                                              | `src/server/audit.ts` |
| Rate limits on public routes and RPCs                               | In prod                                                                                                              | `src/server.ts`       |
| Separate database roles (app / system / read-only)                  | 0138 applied; roles not created (owner lacks CREATEROLE); `atsiq_app` comes from the CNPG managed role at the switch | rls-cutover.md        |
| Database-level audit log (pgaudit)                                  | **Open**                                                                                                             | —                     |
| Who has prod database / cluster access, reviewed quarterly          | **Open (organisational)**                                                                                            | —                     |

## 4. Data in transit

| Control                                                                             | Status                                                                 | Evidence                  |
| ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------- | ------------------------- |
| HTTPS for every user-facing request                                                 | In prod                                                                | GKE gateway + certificate |
| App to database inside the cluster                                                  | **Not encrypted**: 6 of 6 connections without TLS on 2026-12-13        | `pg_stat_ssl`             |
| Fix: `sslmode=require` in `DATABASE_URL` (the database operator already serves TLS) | **Open**: its own step after the appRole switch (one change at a time) | —                         |

## 5. Backups and recovery

| Control                                              | Status                                                                                                                | Evidence         |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | ---------------- |
| Database backups (scheduled, encrypted, off-cluster) | **In progress**: Monday 14 Dec backup work (base backup, WAL archiving, MinIO mirror) is a cut-over prerequisite (P2) | refactor PR #139 |
| Restore tested                                       | **In progress**: test restore is part of P2                                                                           | refactor PR #139 |
| Code backups                                         | `git bundle` to gs://atsiq/backups                                                                                    | —                |

## 6. Local and test data

| Item                                                                                              | Status                                                              |
| ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| Real customer data on the laptop: `atsagent_manning` and four other Manning copies (about 1.3 GB) | **Open**: mask or delete; real-data copies should live only in prod |
| More than 30 leftover test databases                                                              | Clean-up (no real data)                                             |
| Test servers on cloned data must have email turned off                                            | Rule recorded after emails went out on 2026-12-13                   |

## 7. Organisational (not code: your decisions)

- A named security owner, and named owners for each control above.
- Written policies: access control, incident response, vendor management, data retention and erasure (retention periods are now set in the product; the written policy still names who owns them), change management.
- Choosing an auditor, a readiness assessment, then a Type I and later a Type II report.
- Employee security training and background checks.

## 8. Deployment plan (agreed with the PO, 2026-12-14)

The PO chose a single deploy: the SOC 2 code reaches prod through the refactor
cut-over, not a separate Helm deploy of `6dfb806`.

| When                                       | Step                                                                                                                                                        | Status                                                      |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| Sat 13 Dec                                 | #259 encryption at rest deployed (`dfe66c7`)                                                                                                                | Done; file backfill owned by the onboarding session         |
| Sun 13 Dec                                 | RLS M1–M4 merged to live `dev/combined` as `6dfb806` (#261); full local CI green (183/183 test files)                                                       | Done; `dev/combined` frozen                                 |
| Mon 14 Dec 08:15 IST                       | Migrations 0138/0139 on prod with image `6dfb806-migrate`; RLS on 144 tables, 0 forced; app untouched                                                       | Done                                                        |
| Mon 14 Dec                                 | `6dfb806` synced into this repo (#145, merged `12ce419`); migrate Job uses the owner URL (#147); appRole run sheet (#146)                                   | #145 done; #146 and #147 approved, not yet merged           |
| Before the cut-over                        | Cut-over prerequisites: cluster-admin RBAC grant (cert-manager, CNPG cluster read), backups + test restore, Helm baseline; final RC rerun on a fresh export | **Blocked on a cluster admin** for the grant                |
| **To be confirmed, not before Wed 16 Dec** | **Refactor cut-over**: prod moves to this repo, carrying all SOC 2 code (cut-over run sheet in `docs/refactor/evidence/`)                                   | Planned; PO approves the window on the day                  |
| ≥1 day after the cut-over                  | **appRole switch**: secret, `postgres.appRole.enabled`, re-run 0139 grants as owner, shadow-detector day first, then `DATABASE_URL` → `atsiq_app`           | Planned; PO-approved step; reviewed by the security session |
| After the switch                           | `sslmode=require` on both database URLs                                                                                                                     | Planned, separate step                                      |

Rollback for the switch: point `DATABASE_URL` back at the owner and restart.
The migrations stay; `drizzle/rls/off.sql` removes the policies if ever needed.
