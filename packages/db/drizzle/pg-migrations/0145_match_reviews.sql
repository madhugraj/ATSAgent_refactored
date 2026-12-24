-- Match evaluation, phase 1 (docs/match-evaluation-plan.md §4): a recruiter's
-- review of one matching result — thumbs up or down, the short "What's wrong?"
-- form, a CV the agents never showed, or a hiring decision recorded as a
-- verdict — and its fixed answers. Reviews judge the AI only; they never move
-- a candidate. Saved without training consent: nothing reaches
-- training_feedback until a checked batch is approved (phase 4). Idempotent.
create table if not exists match_reviews (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organizations(id) on delete cascade,
  requisition_id uuid not null references requisitions(id) on delete cascade,
  candidate_id uuid not null references candidates(id) on delete cascade,
  application_id uuid references applications(id) on delete set null,
  subject_kind text not null,
  subject_id uuid,
  subject_computed_at timestamptz,
  snapshot jsonb not null,
  entry text not null,
  verdict text,
  reviewer_user_id uuid references users(id) on delete set null,
  duration_ms integer,
  stale_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint match_reviews_subject_check
    check (subject_kind in ('pipeline_score', 'pool_rank', 'unsurfaced')),
  constraint match_reviews_entry_check
    check (entry in ('thumb', 'missing', 'decision', 'workbench', 'spot_check')),
  constraint match_reviews_verdict_check check (verdict is null or verdict in ('up', 'down'))
);
create index if not exists match_reviews_req_idx on match_reviews (org_id, requisition_id, created_at);
create index if not exists match_reviews_candidate_idx on match_reviews (org_id, candidate_id);
create index if not exists match_reviews_reviewer_idx
  on match_reviews (org_id, reviewer_user_id, requisition_id);

create table if not exists match_review_answers (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organizations(id) on delete cascade,
  review_id uuid not null references match_reviews(id) on delete cascade,
  candidate_id uuid not null references candidates(id) on delete cascade,
  layer text not null,
  item_key text not null,
  answer text not null,
  ai_value jsonb,
  corrected_value jsonb,
  cited_claim_id uuid references candidate_claims(id) on delete set null,
  reason_code text,
  weight numeric(3, 2) not null default 1,
  note text,
  created_at timestamptz not null default now(),
  constraint match_review_answers_layer_check
    check (layer in ('parse', 'retrieval', 'scoring', 'rank')),
  constraint match_review_answers_weight_check check (weight between 0 and 1)
);
create unique index if not exists match_review_answers_item_key
  on match_review_answers (review_id, layer, item_key);
create index if not exists match_review_answers_org_idx
  on match_review_answers (org_id, layer, created_at);

-- Row-level security (block from drizzle/rls/policies.sql).
alter table match_review_answers enable row level security;
drop policy if exists tenant_isolation on match_review_answers;
drop policy if exists rls_shadow on match_review_answers;
create policy tenant_isolation on match_review_answers
  using (org_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (org_id = nullif(current_setting('app.org_id', true), '')::uuid);

alter table match_reviews enable row level security;
drop policy if exists tenant_isolation on match_reviews;
drop policy if exists rls_shadow on match_reviews;
create policy tenant_isolation on match_reviews
  using (org_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (org_id = nullif(current_setting('app.org_id', true), '')::uuid);
