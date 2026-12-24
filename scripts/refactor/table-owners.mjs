// Checks that every pgTable in the schema has an owner (map §7 + §10
// proposals awaiting reviewer approval at Gate 1). The owner decides which
// package's /server may WRITE; anyone may read.
// Usage: node table-owners.mjs [schema-path]
//   default schema: <repo-root>/packages/db/src/server/schema.ts
import fs from "node:fs";

const schema =
  process.argv[2] ?? new URL("../../packages/db/src/server/schema.ts", import.meta.url).pathname;

const s = fs.readFileSync(schema, "utf8");
// pgTable("name", ...) — the name may be followed by a newline before the
// comma, so allow whitespace across lines (map §1 fact).
const tables = [...s.matchAll(/pgTable\(\s*"([a-z_]+)"/g)].map((m) => m[1]);

/** Owner map from boundary-map §7. */
const OWNERS = {
  // — approved 2026-11-23 (phase-1 review): 22 tables new at dcb6a4b —
  // (desk is listed once, below: a second `desk:` key silently replaced this one)
  auth: ["users", "sessions", "platform_admins", "notification_states"],
  org: [
    "organizations",
    "org_members",
    "user_roles",
    "departments",
    "master_items",
    "org_profiles",
    "org_profile_versions",
    "org_context_sources",
    "content_templates",
    "org_pool_shares",
  ],
  legal: ["org_agreements"],
  platform: [
    "audit_log",
    "rate_limit_hits",
    "service_request_minutes",
    "slo_alerts",
    "service_tokens",
  ],
  ai: [
    "ai_settings",
    "ai_provider_credentials",
    "ai_usage_events",
    "ai_redteam_checks",
    "training_settings",
    "training_inferences",
    "training_feedback",
    "training_eval_results",
  ],
  requisitions: ["requisitions", "job_descriptions", "role_panels"],
  candidates: [
    "candidates",
    "social_profiles",
    "candidate_notes",
    "candidate_ownership_events",
    "candidate_referrals",
    "talent_requests",
    "talent_request_suggestions",
    "capture_events",
  ],
  pipeline: ["applications", "stage_events"],
  matching: [
    "match_scores",
    "match_score_cache",
    "screening_kits",
    "screening_runs",
    "screening_prep_jobs",
    "candidate_verifications",
  ],
  interviews: [
    "round_negotiations", // ruling 37 (sync 0d8455a)
    "interviews",
    "interview_slot_offers",
    "round_substitutes",
    "panelists",
    "interview_confirmations",
    "plan_change_proposals",
    "scorecard_chases",
    "member_interviewer_profiles",
    "panelist_scorecard_links",
    "evaluations",
    "interview_transcripts",
    "panel_assessments",
    "panel_agent_settings",
    "ai_interviews",
    "candidate_assessments",
    "assessment_settings",
  ],
  offers: [
    "offers",
    "offer_negotiations",
    "compensation_requests",
    "compensation_details",
    "salary_benchmarks",
    "comp_knowledge",
    "hr_incentive_schemes",
    // approved 2026-11-23 (phase-1 review): pay / labour-policy tables
    "pay_zones",
    "pooling_regions",
    "exchange_rates",
    "pay_figures",
    "pay_convention_drafts",
    "policy_sources",
    "policy_reads",
    "policy_briefings",
    "policy_findings",
  ],
  onboarding: [
    "onboarding_documents",
    "hrms_employees",
    "hrms_sync_state",
    "hrms_field_mappings",
    "document_upload_links",
    "onboarding_declarations",
  ],
  integrations: ["source_integrations", "integration_credentials", "org_linkedin_connections"],
  comms: ["email_outbox", "email_settings", "inbox_messages"],
  distribution: [
    "requisition_board_postings",
    "org_job_distribution",
    "job_index_notifications",
    "board_webhook_events",
    "board_sync_state",
  ],
  voice: [
    "screening_calls",
    "phone_screening_settings",
    "voice_worker_heartbeat",
    "call_reviews", // approved (phase-1 review)
  ],
  analytics: ["skill_nodes", "skill_edges", "skill_evidence", "ontology_snapshots"],
  agents: [
    "agent_policies",
    "agent_events",
    "agent_definitions",
    "agent_runs",
    "agent_steps",
    "agent_tasks",
    "agent_metrics_daily",
    "agent_issues",
    "agent_runtime_heartbeat",
    "agent_telemetry_settings",
    "agent_cost_rates",
    "product_catalogue_commercials",
    // approved 2026-11-23 (phase-1 review): studio / workflow tables,
    // writers verified at dcb6a4b
    "agent_blueprints",
    "agent_blueprint_keys",
    "agent_workflows",
    "agent_workflow_versions",
    "agent_workflow_grants",
    "studio_agent_versions",
    "studio_agent_grants",
    "workflow_api_keys",
    "workflow_runs",
  ],
  desk: [
    "demand_outlooks",
    // ruling 24 (2026-12-09): the writer owns them — desk-core / desk write
    // these, not agents (Phase 7 dry run).
    "hiring_conversations",
    "hiring_messages",
    "copilot_messages",
  ],
};

// — sync bca8574 -> 60c03b7 (2026-12-09): 32 tables new in live. Owners
// picked from each table's writer in live (src/server/candidates/*,
// src/server/thesaurus/*, …). Up for the reviewer's approval on the sync PR.
const SYNC_60C03B7 = {
  candidates: [
    "candidate_identity_keys", // identity / dedupe (0095)
    "candidate_merge_suggestions",
    "candidate_merges",
    "candidate_identity_settings",
    "candidate_cv_versions", // writer: server/candidates/versions.server
    "candidate_claims",
    "candidate_archive_imports",
    "candidate_archive_items",
    "candidate_formatted_cvs",
    "candidate_facts", // writer: server/candidates/cv-facts.server
    // ruling 33: per-entity tables stay with their entity
    "candidate_terms",
    "candidate_term_runs",
    "candidate_concepts",
    // writer competencies.server is candidates too (ruling 33, revised)
    "candidate_competencies",
    "candidate_competency_runs",
  ],
  matching: [
    // per-entity match tables stay with matching (ruling 33)
    "profile_match_scores",
    "profile_match_runs",
  ],
  requisitions: ["jd_requirement_profiles", "jd_import_items", "requirement_concepts"], // requirement_concepts: ruling 33
  // Ruling 33 (2026-12-10): shared vocabulary → the new L2 @ats/knowledge;
  // per-entity tables stay with their entity.
  knowledge: [
    "thesaurus_concepts",
    "thesaurus_labels",
    "thesaurus_relations",
    "thesaurus_documents",
    // sector_taxonomy_terms is vocabulary: jd-import (requisitions) writes it
    // through a knowledge-owned function (a downward call), ruling 33 (1)
    "sector_taxonomy_terms",
    "term_vectors",
    "concept_vectors",
    "term_concept_links",
  ],
  ai: ["ai_field_issues"],
  agents: ["org_agent_grants", "org_workflow_profiles"],
  analytics: ["org_insight_builds"],
};
/** New in live #290 (migration 0144): written by the pool-search readers. PROPOSED for the reviewer. */
const SYNC_290 = { candidates: ["search_readings"] };
/** New in live #299 (migrations 0145-0151): written by src/server/match-eval. PROPOSED for the reviewer. */
const SYNC_299 = {
  matching: [
    "match_eval_runs",
    "match_eval_items",
    "match_eval_cases",
    "match_eval_regressions",
    "match_fix_proposals",
    "match_review_batches",
    "match_reviews",
    "match_review_answers",
    "match_calibrations",
    "match_reviewer_weights",
  ],
};
for (const [owner, list] of Object.entries(SYNC_60C03B7)) (OWNERS[owner] ??= []).push(...list);
for (const [owner, list] of Object.entries(SYNC_290)) (OWNERS[owner] ??= []).push(...list);
for (const [owner, list] of Object.entries(SYNC_299)) (OWNERS[owner] ??= []).push(...list);

/**
 * Empty by design: every proposal from the phase-1 review has been approved
 * and merged into OWNERS. The script fails if anything lands here, so a new
 * table cannot pass without an owner decision (review answer 1).
 */
const PROPOSED = {};

const ownerOf = {};
for (const [owner, list] of [...Object.entries(OWNERS), ...Object.entries(PROPOSED)])
  for (const t of list) ownerOf[t] = owner;

const missing = tables.filter((t) => !ownerOf[t]);
const stale = Object.keys(ownerOf).filter((t) => !tables.includes(t));

console.log(`tables in schema: ${tables.length}`);
const byOwner = {};
for (const t of tables) (byOwner[ownerOf[t] ?? "UNOWNED"] ??= []).push(t);
for (const [owner, list] of Object.entries(byOwner).sort())
  console.log(
    `  ${owner.padEnd(14)} ${String(list.length).padStart(3)}  ${owner === "UNOWNED" ? list.join(" ") : ""}`,
  );

if (stale.length) console.log(`\nlisted-but-absent (typo or dropped table?): ${stale.join(" ")}`);
if (missing.length) {
  console.error(`\n${missing.length} tables have no owner:`);
  for (const t of missing) console.error("  " + t);
  process.exit(1);
}
const proposedCount = tables.filter((t) =>
  Object.keys(PROPOSED).some((o) => PROPOSED[o].includes(t)),
).length;
if (proposedCount > 0) {
  console.error(`\n${proposedCount} tables still PROPOSED — an owner decision is pending (F1)`);
  for (const [owner, list] of Object.entries(PROPOSED))
    for (const t of list) if (tables.includes(t)) console.error(`  ${owner}: ${t}`);
  process.exit(1);
}
console.log(`\nok — every table owned`);
