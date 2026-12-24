-- Confidence v1, phase 2 (docs/match-evaluation-plan.md §6): how sure the
-- system is of a CV read, stored on the CV version with the rule version it
-- was computed by (src/lib/match-confidence.ts). Scoring and retrieval
-- confidence are computed when read from the stored score. Idempotent.
alter table candidate_cv_versions add column if not exists parse_confidence numeric(4,3);
alter table candidate_cv_versions add column if not exists parse_checks jsonb;
alter table candidate_cv_versions add column if not exists parse_confidence_version text;
