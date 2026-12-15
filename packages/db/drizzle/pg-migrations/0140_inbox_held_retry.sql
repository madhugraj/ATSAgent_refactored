-- Careers inbox: a mail whose attachment could not be checked as a résumé
-- (AI gateway unavailable) is held and retried automatically on later syncs,
-- at most 3 times over about 24 hours, then left for HR with the text kept.
-- held_text is the attachment text read at receipt (the provider mail may be
-- gone by the next sync). Idempotent.
alter table inbox_messages add column if not exists held_text text;
alter table inbox_messages add column if not exists retry_attempts integer not null default 0;
alter table inbox_messages add column if not exists retry_after timestamptz;
create index if not exists inbox_messages_held_idx
  on inbox_messages (retry_after) where status = 'held';
