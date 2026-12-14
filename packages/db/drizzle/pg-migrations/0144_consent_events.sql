-- Consent events (docs/security/dpdp-rights-retention.md §2.8, §3.5): every
-- grant, renewal and withdrawal by purpose, ready for registered Consent
-- Managers. Backfills the existing opt-outs as withdrawals. Idempotent.

create table if not exists consent_events (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organizations(id) on delete cascade,
  candidate_id uuid not null references candidates(id) on delete cascade,
  purpose text not null,
  action text not null,
  source text not null,
  notice_version text,
  at timestamptz not null default now()
);
create index if not exists consent_events_candidate_idx
  on consent_events (org_id, candidate_id, purpose, at);

insert into consent_events (org_id, candidate_id, purpose, action, source, at)
select c.org_id, c.id, 'contact', 'withdrawn', 'email_link', c.contact_opt_out_at
from candidates c
where c.contact_opt_out_at is not null
  and not exists (select 1 from consent_events e
    where e.candidate_id = c.id and e.purpose = 'contact' and e.action = 'withdrawn');
insert into consent_events (org_id, candidate_id, purpose, action, source, at)
select c.org_id, c.id, 'ai_calls', 'withdrawn', 'email_link', c.ai_call_opt_out_at
from candidates c
where c.ai_call_opt_out_at is not null
  and not exists (select 1 from consent_events e
    where e.candidate_id = c.id and e.purpose = 'ai_calls' and e.action = 'withdrawn');

alter table consent_events enable row level security;
drop policy if exists tenant_isolation on consent_events;
drop policy if exists rls_shadow on consent_events;
create policy tenant_isolation on consent_events
  using (org_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (org_id = nullif(current_setting('app.org_id', true), '')::uuid);

