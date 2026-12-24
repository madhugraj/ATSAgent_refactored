-- Match evaluation, phase 5 (docs/match-evaluation-plan.md §6, §11).
-- Each review answer keeps the confidence the system showed for that
-- question, so "% sure" can be calibrated per organisation: once a layer has
-- 200 counted answers, an isotonic map from shown confidence to how often
-- reviewers agreed is fitted nightly and applied to that layer. Idempotent.
alter table match_review_answers add column if not exists confidence numeric(4,3);

create table if not exists match_calibrations (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organizations(id) on delete cascade,
  layer text not null,
  points jsonb not null default '[]'::jsonb,
  answers integer not null default 0,
  version text not null,
  fitted_at timestamptz not null default now(),
  constraint match_calibrations_layer_check check (layer in ('parse','retrieval','scoring'))
);
create unique index if not exists match_calibrations_org_layer_idx
  on match_calibrations (org_id, layer);

alter table match_calibrations enable row level security;
drop policy if exists tenant_isolation on match_calibrations;
drop policy if exists rls_shadow on match_calibrations;
create policy tenant_isolation on match_calibrations
  using (org_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (org_id = nullif(current_setting('app.org_id', true), '')::uuid);
