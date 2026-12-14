-- Candidate privacy rights (docs/security/dpdp-rights-retention.md, Part A):
-- the request queue with its deadlines, one-time candidate links, the
-- organisation's response days and grievance contact, and the nominee.
-- Idempotent.

create table if not exists data_principal_requests (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organizations(id) on delete cascade,
  candidate_id uuid references candidates(id) on delete set null,
  reference text not null,
  kind text not null,
  source text not null default 'portal',
  status text not null default 'received',
  details jsonb,
  answer jsonb,
  refusal_reason text,
  export_path text,
  export_downloaded_at timestamptz,
  received_at timestamptz not null default now(),
  acknowledged_at timestamptz,
  due_at timestamptz not null,
  extended_until timestamptz,
  extension_reason text,
  answered_at timestamptz,
  handled_by uuid,
  created_at timestamptz not null default now()
);
create unique index if not exists data_principal_requests_reference_key
  on data_principal_requests (org_id, reference);
create index if not exists data_principal_requests_org_status_idx
  on data_principal_requests (org_id, status, due_at);

create table if not exists privacy_request_links (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organizations(id) on delete cascade,
  candidate_id uuid not null references candidates(id) on delete cascade,
  token_hash text not null,
  purpose text not null default 'request',
  request_id uuid references data_principal_requests(id) on delete cascade,
  expires_at timestamptz not null,
  used_at timestamptz,
  created_at timestamptz not null default now()
);
create unique index if not exists privacy_request_links_token_key
  on privacy_request_links (token_hash);

alter table organizations add column if not exists privacy_response_days integer not null default 30;
alter table organizations add column if not exists grievance_contact jsonb;
do $$ begin
  alter table organizations add constraint organizations_privacy_response_days_check
    check (privacy_response_days between 7 and 30);
exception when duplicate_object then null; end $$;
alter table candidates add column if not exists nominee jsonb;

alter table data_principal_requests enable row level security;
drop policy if exists tenant_isolation on data_principal_requests;
drop policy if exists rls_shadow on data_principal_requests;
create policy tenant_isolation on data_principal_requests
  using (org_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (org_id = nullif(current_setting('app.org_id', true), '')::uuid);

alter table privacy_request_links enable row level security;
drop policy if exists tenant_isolation on privacy_request_links;
drop policy if exists rls_shadow on privacy_request_links;
create policy tenant_isolation on privacy_request_links
  using (org_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (org_id = nullif(current_setting('app.org_id', true), '')::uuid);

