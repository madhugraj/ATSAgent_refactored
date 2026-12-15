# DPDP: candidate rights and retention — design

Status: **design, PO decisions recorded** (2026-12-14, §6); review follow-ups
proposed in §7 (PO and counsel to confirm). No code until the refactor
cut-over; PRs then go through the monorepo-split session.

Standard: **the strictest of GDPR, UK GDPR, CCPA/CPRA and the DPDP Act 2023
with its Rules**, applied to every organisation. **Legal counsel must confirm
these values before go-live** (§6).
Owner: the document-upload / encryption session (PR #259 lineage).
Target repo: `ATSAgent_refactored`. Next migrations: **0140**, **0141**, **0142**.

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
- **Acknowledgement within 72 hours**: sent automatically on submit (portal)
  or when HR logs it; `acknowledged_at` recorded. An unacknowledged
  `hr_logged` request raises a health alert at 48 hours.
- **Answer within 30 days of receipt** (GDPR one month; stricter than CPRA's
  45 days and the DPDP 90-day grievance limit). This applies to every kind,
  grievances included. `due_at = received_at + org.privacy_response_days`:
  **default 30, an organisation may shorten it to as little as 7, never
  lengthen it**.
- **One extension only**: up to 30 more days for a complex request, with a
  recorded reason, and the candidate emailed **before the first deadline**.
  `extended_until` and `extension_reason` are recorded, and the extension is
  audited. A second extension is refused.
- **Erasure answer**: within the same 30 days. The answer lists anything kept
  under a legal duty (what, which law, until when) and why.
- **Health rules** `privacy.request_overdue` (hitl, serious),
  `privacy.request_due_soon` (warning, 7 days) and
  `privacy.request_unacknowledged` (serious, 48 h), in
  `apps/web/src/server/agents/health.server.ts`, with tests.
- Every transition writes `audit_log` via `writeAudit`
  (`privacy.request.*`). The candidate is emailed at acknowledgement,
  extension, answer and refusal.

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
  audited with the field name, who and when; the before and after values go
  into the audit row only encrypted (`encryptedJson`), and `eraseCandidatesCore`
  nulls them when the candidate is erased (§3.2); or HR refuses with a reason. Corrections to typed
  onboarding details reset the affected checks so HR re-verifies.
- **Erasure**: calls `eraseCandidatesCore`; the request row keeps only the
  reference, kind, source, dates, status and refusal reason as the proof of
  compliance. In the same transaction `details` and `answer` are set to null
  and `export_path` is cleared (and its file deleted), since they can hold the
  person's name, contact details or corrected values. The answer itself is
  emailed before that, so nothing is lost for the candidate. The same wipe
  runs on every request row of a candidate who is erased for any reason
  (purge, HR action), not only on erasure requests.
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
  acknowledged_at timestamptz,
  extended_until timestamptz,
  extension_reason text,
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
    check (privacy_response_days between 7 and 30),
  add column grievance_contact jsonb;      -- name, email, phone shown on the page
alter table candidates add column nominee jsonb;   -- encrypted
alter table candidates
  add column data_source text,                     -- §2.9
  add column notice_sent_at timestamptz,
  add column notice_pending boolean not null default false;
```

Both tables carry `org_id`: `bun run rls:gen` + RLS policy in the same
migration; `check-rls-coverage` must stay green. Erasure: `candidate_id` is
`set null` on the request (the compliance record outlives the person) and
`details`, `answer` and `export_path` are wiped by `eraseCandidatesCore`
(§2.4); `cascade` on links; `eraseCandidatesCore` also deletes
`<org>/privacy/<id>/`. A test erases a candidate with open and answered
requests and checks that no request row still holds personal data.

### 2.6 Organisation setup

Settings → Privacy: grievance contact (name, email; shown on the privacy page
and in every candidate email footer), response days (7–30), who handles
requests. Until a grievance contact is set, the page and footers show the
organisation owner's email and the settings page warns.

### 2.7 Candidate email footer

**Every** email to a candidate carries a footer that:

- names the organisation as the data fiduciary (controller) for their data;
- links to `/privacy/<org-slug>`;
- states the right to withdraw consent, with a **one-click withdraw link**
  (signed token, as the existing contact-preferences opt-out).

The footer is part of each email, not extra mail, so it is sent even when the
email cap applies. It goes in the shared mail renderer, so no template can
leave it out; a test fails any candidate email without it.

### 2.8 Consent and withdrawal

Withdrawing consent must be as easy as giving it:

- **One click** from the email footer or the privacy page. As with the
  existing opt-out, a GET shows a confirm button and a POST records it, so mail
  scanners can't withdraw by prefetching the link.
- **Applied within 72 hours**: contact and AI calls stop at once. Processing
  that relied on consent (talent pool, AI screening calls) stops, and the
  candidate is queued for erasure unless an open application or a legal duty
  needs the data. In that case the answer says so.
- Logged and audited.

**Consent-event interface** (built now, ready for DPDP-registered Consent
Managers later): every grant, renewal and withdrawal is one row in
`consent_events`:

| Field            | Meaning                                                                             |
| ---------------- | ----------------------------------------------------------------------------------- |
| `candidate_id`   | whose consent                                                                       |
| `purpose`        | `talent_pool`, `ai_calls`, `contact`, `onboarding_documents`                        |
| `action`         | `granted`, `renewed` or `withdrawn`                                                 |
| `source`         | `portal`, `email_link`, `upload_link`, `hr_logged`, or later `consent_manager:<id>` |
| `notice_version` | which notice they saw                                                               |
| `at`             | when                                                                                |

The current consent state is derived from the latest event per purpose. A
Consent Manager adapter will only add a new `source`. The adapter itself is
**not built** until the Data Protection Board's registry is live.

**Talent-pool opt-in is new work.** The code has only `contactOptOutAt` and
`aiCallOptOutAt`, an opt-out; there is no opt-in. Keeping someone in the
talent pool will require an explicit `talent_pool` `granted` event from the
candidate: asked on the upload page and the privacy page, and in a re-consent
email. The organisation can never grant or renew it.

### 2.9 Notice to candidates whose data came from someone else

Under the strictest standard (GDPR Art. 14, DPDP s.5), a person whose data we
did not collect from them must be told. That covers CVs that arrive through
the career mailbox, the browser capture extension, HR uploads and
referrals.

- When such a candidate record is created, a **source notice** is due within
  30 days, or at the first contact if that is sooner. It names the
  organisation, where the data came from, why it is held, how long (§3.1), the
  rights in §2.1 and the privacy page, with the one-click withdraw link. It is
  sent once per candidate and organisation, and is part of the first contact
  email when there is one.
- The record keeps `notice_sent_at` and `data_source` (`career_mailbox`,
  `capture_extension`, `hr_upload`, `referral`, `applied`). A candidate who
  applied themselves gets the notice at application, on the form.
- No email on record: the candidate is flagged `notice_pending`, is not
  contacted or matched until an address exists, and falls under the
  `inactive` clock as usual.
- Health rule `privacy.notice_overdue` (warning) when a notice is past its
  30 days.

### 2.10 Passing erasure on

Erasure covers our copies, then tells everyone the data went to (DPDP
s.8(7), GDPR Art. 17(2) and 19). From the "shared with" record (§2.4):

- **HR system sync**: the connector sends a delete for the person, or, where
  the connector cannot, a task for HR names the system and the record.
- **Job boards and other recipients the organisation sent the profile to**: a
  task for HR lists them; the platform does not hold their credentials.
- **AI provider**: prompts are sent without storage for training; the answer
  states the provider's own short retention window for abuse monitoring, as
  recorded in the platform's provider settings.
- **Mailboxes outside the product** (the organisation's own mail): out of the
  platform's reach; the answer says so and HR is reminded.

The erasure answer lists what was passed on, to whom and when.

### 2.11 Children's data

Recruiting here is for adults. If a date of birth on record shows the person
is under 18, processing stops (no matching, contact or AI calls), the record
is flagged for HR, and it is kept only for as long as it takes to confirm the
age or erase it. Verifiable parental consent (DPDP s.9) is not built; counsel
confirms whether internships or apprenticeships need it.

## 3. Part B — retention and automatic deletion

### 3.1 Data classes and platform defaults

Platform defaults. An organisation may **shorten** any period, never lengthen
it beyond the ceiling.

| Class                   | What                                                                                             | Clock starts                                | Default                                  | Floor | Ceiling   |
| ----------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------- | ---------------------------------------- | ----- | --------- |
| `rejected`              | candidate record, CVs, applications, interviews, evaluations of rejected or withdrawn candidates | rejection or withdrawal decision            | 180 days                                 | 7     | 365       |
| `inactive`              | candidates with no open application                                                              | last activity (see below)                   | 180 days                                 | 7     | 365       |
| `talent_pool`           | candidates who **opted in** (§2.8)                                                               | last `talent_pool` granted or renewed event | 12 months, renewed only by the candidate | 0     | 24 months |
| `onboarding_non_joiner` | onboarding documents and declarations of people who did not join                                 | offer declined, expired or rescinded        | 30 days                                  | 7     | 365       |
| `call_media`            | call recordings and transcripts                                                                  | the round's outcome                         | 90 days                                  | 7     | 365       |
| `candidate_mail`        | mail to and from the candidate                                                                   | message date                                | 180 days                                 | 7     | 365       |
| `privacy_exports`       | access-request ZIPs                                                                              | creation                                    | 7 days, or deleted after one download    | 0     | 7         |
| `privacy_requests`      | the request records (no name after erasure)                                                      | answer                                      | 3 years (proof of compliance)            | —     | —         |
| `training_data`         | existing rule, unchanged                                                                         | —                                           | org setting                              | —     | —         |

Precedence: a candidate with a live `talent_pool` grant is held by the
`talent_pool` class only, and the `rejected` and `inactive` clocks skip them
while the grant lasts. When the grant ends (withdrawn, or expired without
re-consent), the candidate is deleted at the next run unless §3.2 applies.
The candidate's mail, call media and non-joiner onboarding classes keep their
own clocks either way.

Joiners: once a person joins, their records become employee records, which
this product doesn't keep. They are handed to the HR system and then purged
on the `onboarding_non_joiner` clock from the hand-off. A statutory keep-period
is recorded only where a named law requires one, with the law cited in the
policy row.

Last activity means an act by the candidate (an application, a reply, an
upload) or by a person in the organisation on their record (a stage change, a
note, a message HR sent). Mail the platform sends by itself (sourcing
invites, reminders, re-consent, notices) never resets the clock, so no agent
can keep a record alive.

Talent pool: 30 days before expiry the candidate gets one re-consent email.
No answer means deletion. Re-consent is possible once a year, and only by the
candidate.

### 3.2 What is never purged automatically

- a candidate with an **open application** or an offer not yet closed;
- a candidate or application on **legal hold**, the only lasting exemption.
  New columns `legal_hold_until` and `legal_hold_reason` on `candidates`. A
  hold needs a reason and an expiry **at most 12 months** ahead, can be renewed
  with audit, and is shown as a badge. When it expires the purge applies;
- records a request is still working on (an open `data_principal_requests`);
- `audit_log` (kept by its own rule). It holds ids, actions and times, not
  CV content. Where an entry needs a personal value (a correction's before and
  after, §2.4), the value is stored encrypted in the entry and nulled by
  `eraseCandidatesCore`, so the entry outlives the person without their data.

### 3.3 The purge

- **On by default for every organisation, with no opt-out.**
- A scheduled job `retention-purge` (daily, 02:00 IST, inside the existing
  cron set, with limiter coverage like the other `/api/public` jobs) runs per
  organisation:
  1. selects what is past its period by class, minus §3.2;
  2. whole candidates → `eraseCandidatesCore` (files and folders included);
     partial classes (call media, non-joiner onboarding, mail) → a targeted
     delete of those rows and their files;
  3. writes one `audit_log` entry per batch (`retention.purge`, class, count,
     ids hashed) and a `retention_runs` row (date, counts per class, errors).
- **Batching**: at most 500 candidates per org per run; a failed file delete
  aborts that candidate, never orphans files.
- **Preview**: Settings → Retention always shows what the next run would remove
  ("42 inactive candidates, 17 call recordings…"; dry run, same query).
- **Pause**: an owner can pause deletion for **at most 30 days**, with a reason.
  The pause is audited, raises a health warning, and **resumes on its own**.
  At most 30 paused days in any 90, so pauses can't be chained into an off
  switch; a longer need is a legal hold on the records concerned. There is no
  permanent off switch.
- Health rules `retention.run_failed` (serious) and `retention.paused`
  (warning while paused).

### 3.4 Data model (migration 0141)

```sql
create table retention_policies (
  org_id uuid not null references organizations(id) on delete cascade,
  data_class text not null,
  days integer not null check (days between 0 and 730),  -- per-class floor and ceiling enforced in code (§3.1)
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
alter table organizations
  add column retention_paused_until timestamptz,   -- at most now() + 30 days
  add column retention_pause_reason text;
```

RLS for both new tables; `last_activity_at` backfilled from the latest
application/contact/upload timestamp in the migration.

**Rollout**: when the feature first ships, every organisation gets a
**30-day preview**: the settings page lists what would be deleted, and owners
are notified at the start and 7 days before the end. After that, real
deletion starts automatically for everyone.

Existing pools have no opt-in yet, so most of them would go in the first run.
At the start of the preview, every existing candidate in scope with an email
on record gets **one opt-in email**, which also serves as the notice for data
collected before this feature (§2.9, DPDP s.5(2)). Those who opt in move to
the `talent_pool` class; the preview shows owners how many have opted in and
how many will be deleted. Nobody is opted in on their behalf.

### 3.5 Consent events (migration 0142)

```sql
create table consent_events (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organizations(id) on delete cascade,
  candidate_id uuid not null references candidates(id) on delete cascade,
  purpose text not null,          -- talent_pool | ai_calls | contact | onboarding_documents
  action text not null,           -- granted | renewed | withdrawn
  source text not null,           -- portal | email_link | upload_link | hr_logged | consent_manager:<id>
  notice_version text,
  at timestamptz not null default now()
);
create index consent_events_candidate_idx on consent_events (org_id, candidate_id, purpose, at desc);
```

The migration backfills `withdrawn` events from `contact_opt_out_at` and
`ai_call_opt_out_at`. It has RLS, and erasure cascades to it.

### 3.6 Backups and copies

Erased data must not live on in copies:

- Database backups (base backup and WAL) and the object-storage mirror keep
  **30 days**, unlocked (infra/backups), so erased data is gone from them
  within 30 days. The erasure answer states that window.
- After a restore, erasures made since the backup are replayed from
  `erasure_log` (candidate id, org, time; no personal data; a table in migration 0141, with RLS) before the app
  serves traffic. The restore runbook gets that step and a test restore checks
  it.
- One-off database dumps (for releases or rehearsals) carry an expiry of at
  most 30 days in the same bucket rule, or are deleted when the job they were
  made for is done.
- Copies of real data on developer machines are not allowed (SOC 2 status
  §6); test copies are masked.

## 4. Shared work

- Capabilities: `privacy.handle`, `retention.manage` in the roles table.
- `eraseCandidatesCore`: wipes request `details`/`answer`/`export_path`, nulls
  encrypted audit values, writes `erasure_log`, and creates the pass-on tasks
  (§2.10).
- Erasure cascade: `eraseCandidatesCore` deletes `<org>/privacy/<id>/`.
- Training capture: requests and purges are not AI-judged; no
  `captureFeedback`.
- Docs in the same PRs: `apps/web/src/lib/user-manual.ts` §25
  "security-privacy" (rights, privacy page, retention table), the product
  catalogue governance module, `apps/web/docs/security/soc2-status.md`,
  `SECURITY.md`, `README.md`, `roadmap.md`, ER diagram.

## 5. Delivery

| PR  | Scope                                                                                                                                             | Estimate |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| R1  | 0140, privacy page, one-time link, request form, HR-logged requests, queue, 72 h acknowledgement, 30-day deadline and one extension, health rules | 3 days   |
| C1  | 0142, consent events, one-click withdrawal (footer and page), candidate email footer in the shared renderer, talent-pool opt-in and re-consent    | 2 days   |
| R2  | Access export, correction flow, erasure/nomination/withdraw answers, emails                                                                       | 2 days   |
| T1  | 0141, retention settings (shorten only), preview, 30-day first-ship preview, legal hold with 12-month expiry, `last_activity_at` backfill         | 2 days   |
| T2  | Purge job (on for all), partial-class deletes, run log, 30-day self-resuming pause, health rules                                                  | 1.5 days |
| N1  | Source notice (§2.9), opt-in email at first ship, erasure pass-on tasks (§2.10), under-18 flag (§2.11), `erasure_log` and restore replay (§3.6)   | 2 days   |
| D   | Manual, catalogue, SOC 2 status, red-team row (enumeration, link reuse, export of another candidate)                                              | 0.5 day  |

About **13 working days**, plus review. Order R1 → C1 → R2 → T1 → N1 → T2;
D rides in each PR. N1 lands before T2 so the opt-in email goes out at the
start of the first-ship preview.

### Tests

- Link: no enumeration (same answer and timing for unknown emails), single
  use, expiry, another org's candidate never reachable, rate limit.
- Queue: 72 h acknowledgement, 30-day deadline, response days limited to
  7–30, a single extension emailed before the first deadline, overdue health
  rule, role gate, audit on every move.
- Footer: every candidate email has it (render test over all templates),
  including emails sent under the cap; one-click withdrawal (GET never
  changes anything) is applied and audited.
- Consent: state comes from the latest event; the organisation can't grant
  or renew talent-pool consent; the opt-out backfill.
- Export: contains the candidate's decrypted files and fields, excludes other
  people's data and model names, deleted after 7 days.
- Correction: before/after audit, onboarding checks reset.
- Retention: each class's clock; an organisation can't lengthen a period;
  holds (expiry ≤ 12 months), open applications and open requests are
  skipped; files deleted; the dry run changes nothing; a pause expires after
  30 days; batch cap; the first-ship preview.
- Retention: a candidate with a live talent-pool grant is skipped by the
  rejected and inactive clocks and deleted after the grant ends; platform
  mail never resets last activity; pauses can't exceed 30 days in any 90.
- Erasure: no request row or audit entry keeps a personal value; the
  `erasure_log` replay after a restore removes the candidate again; pass-on
  tasks are created for every recorded recipient.
- Notice: every non-applied candidate gets one source notice within 30 days;
  `notice_pending` candidates are never contacted or matched.
- RLS coverage and erasure cascade for the new tables.

## 6. Decisions (PO, 2026-12-14)

The PO chose **the strictest worldwide standard**: the strictest of GDPR,
UK GDPR, CCPA/CPRA and the DPDP Act with its Rules. These replace the answers
recorded earlier the same day. **Legal counsel must confirm them before
go-live.**

1. **Deadlines**: acknowledge within 72 hours; answer every kind, grievances
   included, within 30 days of receipt. Organisations may set 7–30 days, never
   longer. One extension of up to 30 days for complex requests, with a recorded
   reason and the candidate emailed before the first deadline. Erasure is
   answered within 30 days, saying what was kept under a legal duty and why.
   (§2.3)
2. **Retention**: the platform defaults, floors and ceilings in §3.1. An
   organisation may shorten periods, never lengthen them. Talent pool only by
   the candidate's explicit opt-in: 12 months, renewable yearly by the
   candidate alone, capped at 24 months. Joiners' records are handed off, not
   kept; a statutory period applies only where a named law requires it. The
   opt-in doesn't exist yet and is built in C1. (§2.8, §3.1)
3. **Email footer**: yes. Every candidate email names the organisation as data
   fiduciary, links to `/privacy/<org-slug>` and offers one-click consent
   withdrawal, and it is sent even under the email cap. (§2.7)
4. **Consent managers**: support the principle now (one-click withdrawal
   applied within 72 hours, logged and audited, and a consent-event
   interface). The registered Consent Manager adapter waits for the Board's
   registry. (§2.8, §3.5)
5. **Purge**: on for every organisation, no opt-out, after a 30-day preview
   when the feature first ships. Owners can pause for at most 30 days with a
   reason; the pause is audited, raises a health warning and resumes on its
   own. Legal holds are the only lasting exemption: each needs a reason and
   an expiry of at most 12 months, renewable with audit. (§3.2, §3.3)

## 7. Review follow-ups (2026-12-14, proposed)

A review after #155 merged found gaps. The fixes above are proposals; the PO
confirms them and counsel checks them with §6 before go-live.

1. Talent-pool candidates were also caught by the 180-day `rejected` and
   `inactive` clocks: the talent-pool class now takes precedence (§3.1).
2. Request rows and correction audits could keep personal data after
   erasure: both are wiped or encrypted and nulled (§2.4, §2.5, §3.2).
3. Candidates whose data came from someone else got no notice: source
   notice (§2.9).
4. Erasure stopped at our own copies: passing it on (§2.10) and backups
   (§3.6).
5. The first run would delete pools that never had a way to opt in: one
   opt-in email at the start of the preview (§3.4).
6. Small points: pauses capped at 30 days in 90 (§3.3); platform mail no
   longer counts as activity (§3.1); a rule for under-18s (§2.11).
