-- An invite can carry more than one role (granted before the person signs in).
-- invited_role keeps the first; the rest live here and are all inserted into
-- user_roles when the invite is claimed. Idempotent.
alter table public.org_members
  add column if not exists invited_extra_roles public.app_role[] not null default '{}'::public.app_role[];
