-- Match evaluation, phase 4 (docs/match-evaluation-plan.md §9–§10).
-- Fix proposals turned from weighted review answers (glossary terms,
-- requirement rules, weight changes — locked —, parse issues); a person
-- accepts or dismisses each. Review batches gather answers on the
-- organisation's check cadence; an admin approves or rejects a batch, and
-- only an approved batch with training consent on is copied to
-- training_feedback. Proposals and batches hold counts and terms, never a
-- candidate's details; answers keep cascading with the candidate. Idempotent.
create table if not exists match_fix_proposals (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organizations(id) on delete cascade,
  requisition_id uuid references requisitions(id) on delete cascade,
  kind text not null,
  status text not null default 'open',
  dedupe_key text not null,
  title text not null,
  detail jsonb not null default '{}'::jsonb,
  evidence jsonb not null default '{}'::jsonb,
  decided_by uuid references users(id) on delete set null,
  decided_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint match_fix_proposals_kind_check
    check (kind in ('glossary_term','requirement_rule','weight_change','parse_issue')),
  constraint match_fix_proposals_status_check
    check (status in ('open','locked','accepted','dismissed'))
);
create unique index if not exists match_fix_proposals_key_idx
  on match_fix_proposals (org_id, kind, dedupe_key);

create table if not exists match_review_batches (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organizations(id) on delete cascade,
  status text not null default 'ready',
  period_start timestamptz,
  period_end timestamptz not null default now(),
  answers integer not null default 0,
  stats jsonb not null default '{}'::jsonb,
  released integer not null default 0,
  decided_by uuid references users(id) on delete set null,
  decided_at timestamptz,
  created_at timestamptz not null default now(),
  constraint match_review_batches_status_check check (status in ('ready','approved','rejected'))
);
create index if not exists match_review_batches_org_idx
  on match_review_batches (org_id, created_at desc);

alter table match_review_answers add column if not exists batch_id uuid
  references match_review_batches(id) on delete set null;
alter table match_review_answers add column if not exists excluded boolean not null default false;
alter table match_review_answers add column if not exists released_at timestamptz;
create index if not exists match_review_answers_batch_idx on match_review_answers (batch_id)
  where batch_id is not null;
create index if not exists match_review_answers_unbatched_idx on match_review_answers (org_id)
  where batch_id is null;

alter table training_settings add column if not exists review_check_cadence text
  not null default 'weekly';
do $$ begin
  alter table training_settings add constraint training_settings_review_cadence_check
    check (review_check_cadence in ('dynamic','weekly','fortnightly'));
exception when duplicate_object then null; end $$;

alter table match_fix_proposals enable row level security;
drop policy if exists tenant_isolation on match_fix_proposals;
drop policy if exists rls_shadow on match_fix_proposals;
create policy tenant_isolation on match_fix_proposals
  using (org_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (org_id = nullif(current_setting('app.org_id', true), '')::uuid);

alter table match_review_batches enable row level security;
drop policy if exists tenant_isolation on match_review_batches;
drop policy if exists rls_shadow on match_review_batches;
create policy tenant_isolation on match_review_batches
  using (org_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (org_id = nullif(current_setting('app.org_id', true), '')::uuid);
