# Security, privacy and data storage: SOC 2 status

**One place for the whole picture.** Other documents hold the detail
(SECURITY.md, docs/security/rls-design.md, rls-cutover.md); this page says
what is protected, what is proven, what is still open, and who owns it.
Update it in the same change as any control.
Platform super admins also see this page in the app, at Platform → SOC 2
status (/platform-soc2), as it shipped in the running release.

Last checked: 2026-12-14. Prod runs code `dfe66c7`; its database is at migration **0139** (RLS
policies present, not yet enforced). Live `dev/combined` is frozen at `6dfb806`; this repo
(ATSAgent_refactored) carries that code and becomes prod at the cut-over (§9).

SOC 2 is an audit by an independent CPA firm, not something software can
claim on its own. This page tracks readiness for the Security, Confidentiality
and Privacy criteria. "Done" means built and tested; "In prod" means live.

## 1. Data at rest

| Control                                                                                          | Status                                                                                             | Evidence                                      |
| ------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| Stored credentials (OAuth, SMTP, AI keys) encrypted, AES-256-GCM                                 | In prod                                                                                            | `src/server/crypto.ts` `encryptSecret`        |
| Stored files (CVs, documents, recordings) encrypted, AES-256-GCM                                 | In prod (#259); one-time backfill `scripts/encrypt-at-rest.ts` being run by the onboarding session | `src/server/storage.ts`                       |
| Sensitive onboarding fields (extracted text, declarations, pay, experience, education) encrypted | In prod (#259)                                                                                     | encrypted column types in `drizzle/schema.ts` |
| Keys derived per use (HKDF) from `SECRET_ENCRYPTION_KEY`, held in the Kubernetes secret          | In prod                                                                                            | `src/server/crypto.ts`                        |
| Database disks                                                                                   | Google persistent disks (encrypted by Google by default)                                           | —                                             |
| Laptop disk (local copies)                                                                       | FileVault on                                                                                       | `fdesetup status`                             |

## 2. Tenant isolation (who can see which organisation's data)

| Control                                                                                                     | Status                                                                    | Evidence                                                                              |
| ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Every tenant query filters on `org_id` in app code                                                          | In prod                                                                   | AGENTS.md invariant, `src/lib/auth.middleware.ts`                                     |
| Postgres row-level security on 143 tenant tables + pool shares                                              | **Policies in prod DB** (0139, 2026-12-14), not enforced until the switch | migration 0139, `scripts/rls-enforce.test.ts`, live runs on 2026-12-12 and 2026-12-13 |
| App connects as `atsiq_app` (filtered); migrations and cross-org jobs as owner                              | **Not in prod**: the cutover step in the deploy plan below                | `docs/security/rls-cutover.md`                                                        |
| Public links, agent runs, outbox email scoped to one organisation                                           | Code ships at the cut-over (§9)                                           | `src/server/link-scope.ts`                                                            |
| CI blocks new tenant tables without RLS, and new cross-org code                                             | Done; must run in this repo's CI with paths updated (§9)                  | `scripts/check-rls-coverage.ts`, `scripts/check-system-scope.ts`                      |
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
| App to database inside the cluster                                                  | **Not yet encrypted** (checked 2026-12-13)                             | —                         |
| Fix: `sslmode=require` in `DATABASE_URL` (the database operator already serves TLS) | **Open**: its own step after the appRole switch (one change at a time) | —                         |

## 5. Backups and recovery

| Control                                              | Status                                                                                                                | Evidence         |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | ---------------- |
| Database backups (scheduled, encrypted, off-cluster) | **In progress**: Monday 14 Dec backup work (base backup, WAL archiving, MinIO mirror) is a cut-over prerequisite (P2) | refactor PR #139 |
| Restore tested                                       | **In progress**: test restore is part of P2                                                                           | refactor PR #139 |
| Code backups                                         | `git bundle` to a private cloud storage bucket                                                                        | —                |

## 6. Local and test data

| Item                                                   | Status                                                              |
| ------------------------------------------------------ | ------------------------------------------------------------------- |
| Copies of real customer data on developer machines     | **Open**: mask or delete; real-data copies should live only in prod |
| More than 30 leftover test databases                   | Clean-up (no real data)                                             |
| Test servers on cloned data must have email turned off | Rule recorded after emails went out on 2026-12-13                   |

## 7. Privacy rights and retention (DPDP Act 2023, strictest worldwide standard)

Decided 2026-12-14: the product follows the strictest of GDPR, UK GDPR,
CCPA/CPRA and DPDP and its Rules. Design: `docs/security/dpdp-rights-retention.md`
(on `main`, PR #155; owner as named there). Implementation follows the cut-over:
about 11 days of work, migrations 0140–0142. **Legal counsel confirms before go-live.**

| Control                                                                            | Policy                                                                                                                                                                                                                                                                                  | Status                                                                  |
| ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Erasure of a candidate (record, files, onboarding, CV-derived data, training data) | Within 30 days of a request; the answer says what was kept under a legal duty                                                                                                                                                                                                           | **In prod** (erasure); request flow planned                             |
| Candidate access, correction, grievance, nomination requests (s.11–14)             | Public privacy page per organisation, email-verified; acknowledged in 72 h, answered in 30 days (org may set 7–30, one 30-day extension with notice); one-time encrypted export, deleted after 7 days; every step audited                                                               | **Open**: designed                                                      |
| Retention and automatic deletion (s.8(7))                                          | Rejected/withdrawn and inactive: 180 days; onboarding documents of non-joiners: 30 days; call recordings and transcripts: 90 days; candidate mail: 180 days; exports: 7 days; ceiling 365 days (talent pool: 24 months, by the candidate's own consent); organisations may only shorten | **Open**: designed                                                      |
| Talent pool                                                                        | Only with the candidate's explicit opt-in, 12 months, renewed only by the candidate (cap 24 months)                                                                                                                                                                                     | **Open**: opt-in does not exist yet (only contact and AI-call opt-outs) |
| Purge                                                                              | On for every organisation, no opt-out; 30-day preview at first ship; pause at most 30 days with reason, resumes on its own; legal holds at most 12 months, renewable with audit                                                                                                         | **Open**: designed                                                      |
| Privacy notice in every candidate email                                            | Footer names the organisation, links the privacy page and the right to withdraw consent                                                                                                                                                                                                 | **Open**: designed                                                      |
| Consent withdrawal                                                                 | One click from the privacy page or an email, applied within 72 h, audited; DPDP Consent Manager adapter deferred until the Board's registry is live                                                                                                                                     | **Open**: designed                                                      |
| Model training data                                                                | Off until an owner agrees; retention 30–3,650 days set by the owner                                                                                                                                                                                                                     | In prod                                                                 |

Before deletion switches on, tell existing customers:
their talent pools need candidates to opt in.

## 8. Organisational (not code: your decisions)

- A named security owner, and named owners for each control above.
- Written policies: access control, incident response, vendor management, data retention and erasure, change management.
- Choosing an auditor, a readiness assessment, then a Type I and later a Type II report.
- Employee security training and background checks.

## 9. Deployment plan (agreed with the PO, 2026-12-14)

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
