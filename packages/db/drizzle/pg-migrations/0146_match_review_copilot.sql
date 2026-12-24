-- Match reviews through Aditi (docs/match-evaluation-plan.md §7.4).
-- copilot_messages.review: results Aditi listed that the person can rate in
-- chat, and a review she filled in for the person to check and save.
-- match_reviews.prefill: what Aditi proposed, kept beside what was saved.
alter table copilot_messages add column if not exists review jsonb;
alter table match_reviews add column if not exists prefill jsonb;
