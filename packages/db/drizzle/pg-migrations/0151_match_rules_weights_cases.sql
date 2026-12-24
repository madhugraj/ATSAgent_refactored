-- Match evaluation follow-ups (docs/match-evaluation-plan.md §8–§9, §6).
-- * requisitions.requirement_rules: requirement rules accepted from match
--   reviews, held by the pool ranking ("strict" / "lenient").
-- * match_review_answers.contradicts / contradiction_resolved_at: an answer
--   that says a requirement is missing when the AI cited this candidate's own
--   CV line weighs 0 until the HR head, CBO or an owner upholds it.
-- * match_review_answers.confidence_kind: "shown" when stored at answer time,
--   "reconstructed" when backfilled from the unchanged stored score.
-- * match_reviewer_weights: each reviewer's weight from agreement with other
--   reviewers (Cohen's kappa, 20+ overlaps) and with hiring outcomes (10+).
-- * match_eval_cases / match_eval_regressions: the organisation's own
--   regression set — corrections from approved batches — and how many the
--   system gets right today. Cases name a candidate and cascade with them.
-- Idempotent.
alter table requisitions add column if not exists requirement_rules jsonb not null default '[]'::jsonb;

alter table match_review_answers add column if not exists contradicts boolean not null default false;
alter table match_review_answers add column if not exists contradiction_resolved_at timestamptz;
alter table match_review_answers add column if not exists confidence_kind text;
do $$ begin
  alter table match_review_answers add constraint match_review_answers_confidence_kind_check
    check (confidence_kind is null or confidence_kind in ('shown','reconstructed'));
exception when duplicate_object then null; end $$;
update match_review_answers set confidence_kind = 'shown'
  where confidence is not null and confidence_kind is null;

create table if not exists match_reviewer_weights (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organizations(id) on delete cascade,
  user_id uuid not null references users(id) on delete cascade,
  "overlaps" integer not null default 0,
  kappa numeric(4,3),
  outcomes integer not null default 0,
  outcome_agreement numeric(4,3),
  weight numeric(3,2) not null default 1,
  updated_at timestamptz not null default now(),
  constraint match_reviewer_weights_weight_check check (weight between 0 and 1)
);
create unique index if not exists match_reviewer_weights_org_user_idx
  on match_reviewer_weights (org_id, user_id);

create table if not exists match_eval_cases (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organizations(id) on delete cascade,
  requisition_id uuid not null references requisitions(id) on delete cascade,
  candidate_id uuid not null references candidates(id) on delete cascade,
  subject_kind text not null,
  layer text not null,
  item_key text not null,
  expected text not null,
  ai_at_review text,
  source_answer_id uuid references match_review_answers(id) on delete set null,
  created_at timestamptz not null default now()
);
create unique index if not exists match_eval_cases_source_idx
  on match_eval_cases (source_answer_id) where source_answer_id is not null;
create index if not exists match_eval_cases_org_idx on match_eval_cases (org_id);

create table if not exists match_eval_regressions (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organizations(id) on delete cascade,
  cases integer not null default 0,
  passing integer not null default 0,
  checked integer not null default 0,
  by_layer jsonb not null default '{}'::jsonb,
  run_at timestamptz not null default now()
);
create index if not exists match_eval_regressions_org_idx
  on match_eval_regressions (org_id, run_at desc);

alter table match_eval_cases enable row level security;
drop policy if exists tenant_isolation on match_eval_cases;
drop policy if exists rls_shadow on match_eval_cases;
create policy tenant_isolation on match_eval_cases
  using (org_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (org_id = nullif(current_setting('app.org_id', true), '')::uuid);

alter table match_eval_regressions enable row level security;
drop policy if exists tenant_isolation on match_eval_regressions;
drop policy if exists rls_shadow on match_eval_regressions;
create policy tenant_isolation on match_eval_regressions
  using (org_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (org_id = nullif(current_setting('app.org_id', true), '')::uuid);

alter table match_reviewer_weights enable row level security;
drop policy if exists tenant_isolation on match_reviewer_weights;
drop policy if exists rls_shadow on match_reviewer_weights;
create policy tenant_isolation on match_reviewer_weights
  using (org_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (org_id = nullif(current_setting('app.org_id', true), '')::uuid);
