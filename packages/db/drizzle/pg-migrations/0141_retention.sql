-- Retention and automatic deletion (docs/security/dpdp-rights-retention.md,
-- Part B): per-class periods an organisation may only shorten, run log,
-- legal holds, bounded pauses, and the candidate's last activity.
-- Idempotent.

create table if not exists retention_policies (
  org_id uuid not null references organizations(id) on delete cascade,
  data_class text not null,
  days integer not null,
  updated_by uuid,
  updated_at timestamptz not null default now(),
  primary key (org_id, data_class),
  constraint retention_policies_days_check check (days between 0 and 730)
);

create table if not exists retention_runs (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organizations(id) on delete cascade,
  ran_at timestamptz not null default now(),
  dry_run boolean not null default false,
  counts jsonb not null,
  errors jsonb
);
create index if not exists retention_runs_org_ran_idx on retention_runs (org_id, ran_at);

alter table organizations add column if not exists retention_paused_until timestamptz;
alter table organizations add column if not exists retention_pause_reason text;
-- Every organisation starts with a 30-day preview; real deletion begins after it.
alter table organizations add column if not exists retention_preview_ends_at timestamptz;
update organizations set retention_preview_ends_at = now() + interval '30 days'
  where retention_preview_ends_at is null;

alter table candidates add column if not exists legal_hold_until timestamptz;
alter table candidates add column if not exists legal_hold_reason text;
alter table candidates add column if not exists last_activity_at timestamptz;
update candidates c set last_activity_at = greatest(
    c.created_at,
    coalesce((select max(a.last_activity_at) from applications a where a.candidate_id = c.id), c.created_at),
    coalesce((select max(m.received_at) from inbox_messages m where m.candidate_id = c.id), c.created_at)
  )
  where c.last_activity_at is null;
alter table candidates alter column last_activity_at set default now();
alter table candidates alter column last_activity_at set not null;

alter table retention_policies enable row level security;
drop policy if exists tenant_isolation on retention_policies;
drop policy if exists rls_shadow on retention_policies;
create policy tenant_isolation on retention_policies
  using (org_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (org_id = nullif(current_setting('app.org_id', true), '')::uuid);

alter table retention_runs enable row level security;
drop policy if exists tenant_isolation on retention_runs;
drop policy if exists rls_shadow on retention_runs;
create policy tenant_isolation on retention_runs
  using (org_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (org_id = nullif(current_setting('app.org_id', true), '')::uuid);

