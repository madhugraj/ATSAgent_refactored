-- Match evaluation workbench, phase 3 (docs/match-evaluation-plan.md §7.3).
-- A run is one evaluation of one role: a sample of its results by stratum
-- (top, near the cut-offs, low confidence, spot check, never shown), ordered
-- by priority, reviewed by recruiters until the stop rule. Items name a
-- candidate and cascade with them. Owners set the probe budget (AI reviews of
-- CVs never shown, per run). Idempotent.
create table if not exists match_eval_runs (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organizations(id) on delete cascade,
  requisition_id uuid not null references requisitions(id) on delete cascade,
  status text not null default 'open',
  confidence_before jsonb,
  confidence_after jsonb,
  progress jsonb not null default '[]'::jsonb,
  probe jsonb,
  stop_reason text,
  created_by uuid references users(id) on delete set null,
  created_at timestamptz not null default now(),
  completed_at timestamptz,
  constraint match_eval_runs_status_check check (status in ('open','done'))
);
create index if not exists match_eval_runs_org_req_idx
  on match_eval_runs (org_id, requisition_id, created_at desc);

create table if not exists match_eval_items (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organizations(id) on delete cascade,
  run_id uuid not null references match_eval_runs(id) on delete cascade,
  candidate_id uuid not null references candidates(id) on delete cascade,
  subject_kind text not null,
  stratum text not null,
  confidence numeric(4,3),
  impact numeric(3,2) not null default 0.5,
  probe_score integer,
  overlap boolean not null default false,
  created_at timestamptz not null default now(),
  constraint match_eval_items_subject_check
    check (subject_kind in ('pipeline_score','pool_rank','unsurfaced')),
  constraint match_eval_items_stratum_check
    check (stratum in ('top','cutoff','low_confidence','spot_check','never_shown'))
);
create unique index if not exists match_eval_items_run_cand_idx
  on match_eval_items (run_id, candidate_id, subject_kind);
create index if not exists match_eval_items_org_idx on match_eval_items (org_id);

alter table match_reviews add column if not exists eval_run_id uuid
  references match_eval_runs(id) on delete set null;
create index if not exists match_reviews_eval_run_idx on match_reviews (eval_run_id)
  where eval_run_id is not null;

alter table training_settings add column if not exists probe_budget integer not null default 20;
do $$ begin
  alter table training_settings add constraint training_settings_probe_budget_check
    check (probe_budget between 0 and 100);
exception when duplicate_object then null; end $$;

alter table match_eval_items enable row level security;
drop policy if exists tenant_isolation on match_eval_items;
drop policy if exists rls_shadow on match_eval_items;
create policy tenant_isolation on match_eval_items
  using (org_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (org_id = nullif(current_setting('app.org_id', true), '')::uuid);

alter table match_eval_runs enable row level security;
drop policy if exists tenant_isolation on match_eval_runs;
drop policy if exists rls_shadow on match_eval_runs;
create policy tenant_isolation on match_eval_runs
  using (org_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (org_id = nullif(current_setting('app.org_id', true), '')::uuid);
