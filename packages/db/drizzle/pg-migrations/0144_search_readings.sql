-- Demo fixes (2026-12): searches understood by meaning.
-- search_readings keeps how a free-text pool search or a role's must-haves were
-- read (src/server/thesaurus/query-understanding.server.ts,
-- src/server/candidates/quick-fit.server.ts), so the same words always give the
-- same reading. copilot_messages.follow_up marks Aditi's follow-up questions
-- (with the replies offered) so the server can cap them at two in a row.
-- Idempotent.
alter table copilot_messages add column if not exists follow_up jsonb;
create table if not exists search_readings (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organizations(id) on delete cascade,
  kind text not null,
  key text not null,
  reading jsonb not null,
  created_at timestamptz not null default now()
);
create unique index if not exists search_readings_key on search_readings (org_id, kind, key);

alter table search_readings enable row level security;
drop policy if exists tenant_isolation on search_readings;
drop policy if exists rls_shadow on search_readings;
create policy tenant_isolation on search_readings
  using (org_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (org_id = nullif(current_setting('app.org_id', true), '')::uuid);
