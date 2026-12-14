# DPDP: candidate rights and retention — design

Status: **design, for PO review** (2026-12-14). No code until the refactor
cut-over; PRs then go through the monorepo-split session.
Owner: the document-upload / encryption session (PR #259 lineage).
Target repo: `ATSAgent_refactored`. Next migrations: **0140**, **0141**.

## 1. Why

A product audit on 2026-12-14 found two DPDP Act 2023 gaps:

| Gap                                                                                          | Act                                                                              | Today                                                                               |
| -------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| A candidate cannot see, correct or complete their data, raise a grievance, or name a nominee | s.11 access, s.12 correction and erasure, s.13 grievance, s.14 nomination        | An org user can erase a candidate (`eraseCandidatesCore`); nothing candidate-facing |
| Personal data is kept forever once its purpose is served                                     | s.8(7) erase when the purpose is no longer served, unless law requires retention | Only training data has a retention period (`training_settings.retention_days`)      |

Encryption at rest (s.8(5)) and erasure of onboarding files shipped in #259.

Our role: each **organisation is the Data Fiduciary** for its candidates;
ATSIQ is its **Data Processor**. So requests go to the organisation's queue,
the organisation answers them, and the platform gives it the tools, defaults
and deadlines. A platform admin never answers a request.

## 2. Part A — candidate rights requests

### 2.1 What a candidate can ask

| Kind               | Act    | What the organisation does                                                                |
| ------------------ | ------ | ----------------------------------------------------------------------------------------- |
| `access`           | s.11   | Sends a summary and a download of their personal data and the processing done on it       |
| `correction`       | s.12   | Corrects or completes a field, or explains why not                                        |
| `erasure`          | s.12   | Erases through `eraseCandidatesCore`, unless a hold or legal duty applies (it says which) |
| `grievance`        | s.13   | Replies to a complaint about how their data was handled                                   |
| `nomination`       | s.14   | Records a person to exercise these rights on their death or incapacity                    |
| `withdraw_consent` | s.6(4) | Stops processing that relied on consent; usually ends in erasure                          |

### 2.2 How a candidate makes a request

1. **Privacy page** `/privacy/<org-slug>` (public, rate-limited with every
   public path in `src/server.ts`, `noindex`). It names the organisation, its
   grievance contact (§2.6) and the request kinds.
2. The candidate types the **email the organisation knows them by**. We always
   answer "If we hold data for this email, a link is on its way" — no account
   enumeration.
3. If the email matches a candidate in that organisation, we email a
   **one-time link** (24 h, single use, SHA-256 of the token stored — the same
   pattern as `document_upload_links`). No match → no mail, same answer.
4. The link opens the request form: kind, details, for corrections the field
   and the new value with optional proof (upload reuses the encrypted storage
   path `<org>/privacy/<candidate>/…`).
5. On submit: a `data_principal_requests` row, an audit entry, an
   acknowledgement email with a reference number, and a notification to the
   organisation's privacy handlers.

Identity is "controls the email on record". For `erasure` and `access`
exports the download link also goes only to that email. HR can mark a request
**"needs more proof"** (e.g. a name change) and the candidate replies through
the same link.

Requests also arrive by mail or phone: HR can **log one on the candidate's
behalf** (source `hr_logged`), so every request lands in one queue with one
clock.

### 2.3 Organisation-side queue

- **Settings → Privacy requests** (owner, HR head; new capability
  `privacy.handle`). Columns: reference, kind, candidate, received, due,
  status, handler.
- Status: `received → verifying → in_progress → answered | refused | withdrawn`.
  A refusal needs a reason from a fixed list (legal duty to retain, active
  legal hold, identity not confirmed, not our data) plus free text.
- **Deadline**: `due_at = received_at + org.privacy_response_days` (default
  **30 days**, owner may shorten, never lengthen beyond the platform maximum
  of **90 days** — the DPDP Rules outer limit; confirm with legal, §6).
- **Health rule** `privacy.request_overdue` (hitl, serious) and
  `privacy.request_due_soon` (warning, 7 days), in
  `apps/web/src/server/agents/health.server.ts`, with tests.
- Every transition writes `audit_log` via `writeAudit`
  (`privacy.request.*`). The candidate is emailed at answer/refusal.

### 2.4 Answers

- **Access export**: a ZIP built server-side, stored encrypted at
  `<org>/privacy/<candidate>/export-<ref>.zip`, downloadable once through a
  7-day link mailed to the candidate. Contents:
  - `summary.pdf` / `data.json`: profile, contacts, applications and stages,
    interview and assessment outcomes (scores and notes as stored), offers,
    onboarding declarations (decrypted), consent records, agent actions on
    them, and **who it was shared with** (panelists, HRMS sync, job boards);
  - their own files: CVs, onboarding documents, call recordings and
    transcripts.
  - Excluded: other people's personal data (panelists' private notes are
    summarised, reviewer names kept as roles), internal model names (AGENTS.md
    vendor rule), security logs.
    The export is deleted after download or 7 days.
- **Correction**: HR edits the field in place from the request (a diff view),
  audited with before/after; or refuses with a reason. Corrections to typed
  onboarding details reset the affected checks so HR re-verifies.
- **Erasure**: calls `eraseCandidatesCore`; the request row keeps only the
  reference, kind, dates and outcome (no name) as the proof of compliance.
- **Nomination**: stored on the candidate (`nominee` encrypted JSON: name,
  relation, email). A nominee's later request is handled as `hr_logged` with
  proof.

### 2.5 Data model (migration 0140)

```sql
create table data_principal_requests (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organizations(id) on delete cascade,
  candidate_id uuid references candidates(id) on delete set null,
  reference text not null,                 -- e.g. PR-2026-000123, unique per org
  kind text not null,                      -- access | correction | erasure | grievance | nomination | withdraw_consent
  source text not null default 'portal',   -- portal | hr_logged
  status text not null default 'received',
  details jsonb,                           -- encrypted (encryptedJson)
  answer jsonb,                            -- encrypted
  refusal_reason text,
  export_path text,
  received_at timestamptz not null default now(),
  due_at timestamptz not null,
  answered_at timestamptz,
  handled_by uuid,
  created_at timestamptz not null default now(),
  unique (org_id, reference)
);
create table privacy_request_links (       -- one-time candidate links
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organizations(id) on delete cascade,
  candidate_id uuid not null references candidates(id) on delete cascade,
  token_hash text not null unique,
  request_id uuid references data_principal_requests(id) on delete cascade,
  expires_at timestamptz not null,
  used_at timestamptz
);
alter table organizations
  add column privacy_response_days integer not null default 30
    check (privacy_response_days between 1 and 90),
  add column grievance_contact jsonb;      -- name, email, phone shown on the page
alter table candidates add column nominee jsonb;   -- encrypted
```

Both tables carry `org_id`: `bun run rls:gen` + RLS policy in the same
migration; `check-rls-coverage` must stay green. Erasure: `candidate_id` is
`set null` on the request (the compliance record outlives the person),
`cascade` on links; `eraseCandidatesCore` also deletes `<org>/privacy/<id>/`.

### 2.6 Organisation setup

Settings → Privacy: grievance contact (name, email; shown on the privacy page
and in candidate emails), response days, who handles requests. Until a
grievance contact is set, the page shows the organisation owner's email and
the settings page warns.

## 3. Part B — retention and automatic deletion

### 3.1 Data classes and platform defaults

| Class                   | What                                                             | Clock starts                                                                     | Default                                                                   |
| ----------------------- | ---------------------------------------------------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `candidate_inactive`    | candidate record, CVs, scores, notes                             | last activity (application change, contact, upload) with **no open application** | 365 days                                                                  |
| `rejected_applications` | application, interviews, evaluations                             | rejection / withdrawal                                                           | 365 days                                                                  |
| `onboarding_non_joiner` | onboarding documents and declarations of people who did not join | offer declined/expired/rescinded                                                 | 180 days                                                                  |
| `onboarding_joiner`     | the same for people who joined                                   | joining date                                                                     | 90 days after HRMS hand-off (the employer's HR system becomes the record) |
| `call_media`            | call recordings and transcripts                                  | call end                                                                         | 180 days                                                                  |
| `privacy_exports`       | access-request ZIPs                                              | creation                                                                         | 7 days (fixed)                                                            |
| `privacy_requests`      | the request records (no name after erasure)                      | answer                                                                           | 3 years (proof of compliance)                                             |
| `training_data`         | existing rule, unchanged                                         | —                                                                                | org setting 30–3,650                                                      |

The owner can change each value in Settings → Privacy → Retention, between a
**floor** (30 days; 7 for exports) and a **ceiling** (3,650 days). Changes are
audited. Talent-pool members who **opted in** to be kept (contact-preferences
consent) use `candidate_inactive` counted from their last consent renewal;
the yearly "still want to hear from us?" mail renews it.

### 3.2 What is never purged automatically

- a candidate with an **open application** or an offer not yet closed;
- a candidate or application on **legal hold** (new: `legal_hold_until`,
  `legal_hold_reason` on `candidates`; set by owner/HR head, audited, shown
  as a badge);
- records a request is still working on (an open `data_principal_requests`);
- `audit_log` (kept by its own rule; it holds ids, not CV content).

### 3.3 The purge

- A scheduled job `retention-purge` (daily, 02:00 IST, inside the existing
  cron set, with limiter coverage like the other `/api/public` jobs) per
  organisation:
  1. selects what is past its period by class, minus §3.2;
  2. whole candidates → `eraseCandidatesCore` (files and folders included);
     partial classes (call media, non-joiner onboarding) → a targeted delete
     of those rows and their files;
  3. writes one `audit_log` entry per batch (`retention.purge`, class, count,
     ids hashed) and a `retention_runs` row (date, counts per class, errors).
- **Batching**: at most 500 candidates per org per run; a failed file delete
  aborts that candidate, never orphans files.
- **Preview**: Settings → Retention shows "next run would remove: 42 inactive
  candidates, 17 call recordings…" (dry run, same query).
- **Notice**: 30 days before a talent-pool member is purged they get one email
  offering to stay (renews consent). Others are not emailed.
- **Kill switch**: per-organisation "pause automatic deletion" (owner only,
  audited, health warning while paused > 30 days).
- Health rule `retention.run_failed` (serious) and `retention.paused` (warning).

### 3.4 Data model (migration 0141)

```sql
create table retention_policies (
  org_id uuid not null references organizations(id) on delete cascade,
  data_class text not null,
  days integer not null check (days between 7 and 3650),
  updated_by uuid, updated_at timestamptz not null default now(),
  primary key (org_id, data_class)
);                                        -- absent row = platform default
create table retention_runs (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organizations(id) on delete cascade,
  ran_at timestamptz not null default now(),
  dry_run boolean not null default false,
  counts jsonb not null, errors jsonb
);
alter table candidates
  add column legal_hold_until date,
  add column legal_hold_reason text,
  add column last_activity_at timestamptz;   -- maintained on writes; backfilled
alter table organizations add column retention_paused_at timestamptz;
```

RLS for both new tables; `last_activity_at` backfilled from the latest
application/contact/upload timestamp in the migration.

**Rollout**: ships with purge **off** (dry run only) for two weeks; owners see
the preview and a banner; then switches on per organisation when the owner
confirms, or on a platform date announced in advance.

## 4. Shared work

- Capabilities: `privacy.handle`, `retention.manage` in the roles table.
- Erasure cascade: `eraseCandidatesCore` deletes `<org>/privacy/<id>/`.
- Training capture: requests and purges are not AI-judged; no
  `captureFeedback`.
- Docs in the same PRs: `apps/web/src/lib/user-manual.ts` §25
  "security-privacy" (rights, privacy page, retention table), the product
  catalogue governance module, `apps/web/docs/security/soc2-status.md`,
  `SECURITY.md`, `README.md`, `roadmap.md`, ER diagram.

## 5. Delivery

| PR  | Scope                                                                                                | Estimate |
| --- | ---------------------------------------------------------------------------------------------------- | -------- |
| R1  | 0140, privacy page, one-time link, request form, HR-logged requests, queue, deadlines, health rules  | 2.5 days |
| R2  | Access export, correction flow, erasure/nomination/withdraw answers, emails                          | 2 days   |
| T1  | 0141, retention settings and preview (dry run only), legal hold, `last_activity_at` backfill         | 2 days   |
| T2  | Purge job, partial-class deletes, run log, health rules, talent-pool notice, kill switch             | 1.5 days |
| D   | Manual, catalogue, SOC 2 status, red-team row (enumeration, link reuse, export of another candidate) | 0.5 day  |

About **8.5 working days**, plus review. Order R1 → R2 → T1 → T2; D rides in
each PR.

### Tests

- Link: no enumeration (same answer and timing for unknown emails), single
  use, expiry, another org's candidate never reachable, rate limit.
- Queue: deadline maths, overdue health rule, role gate, audit on every move.
- Export: contains the candidate's decrypted files and fields, excludes other
  people's data and model names, deleted after 7 days.
- Correction: before/after audit, onboarding checks reset.
- Retention: each class's clock; holds, open applications and open requests
  are skipped; files deleted; dry run changes nothing; paused org skipped;
  batch cap.
- RLS coverage and erasure cascade for the new tables.

## 6. Open questions for the PO / legal

1. Response deadline: 30-day default and 90-day ceiling — confirm against the
   notified DPDP Rules and the customer contracts.
2. Default retention values in §3.1 — especially `candidate_inactive` (365)
   and `onboarding_joiner` (90 after hand-off). Some customers may need
   longer for labour-law reasons; is per-org override enough?
3. Should the privacy page be linked from every candidate email footer (we
   recommend yes) and from the careers page?
4. Consent managers (DPDP s.6(7)–(9)): out of scope until the registry is
   live; confirm.
5. Purge switch-on: per-organisation confirmation, or a platform date?
