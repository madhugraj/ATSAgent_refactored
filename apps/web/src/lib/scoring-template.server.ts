// SHIM: remove in Phase 8 — moved to @ats/requisitions/server (sync 60c03b7).
export {
  type ScoringTemplate,
  PLATFORM_DEFAULT_TEMPLATE,
  getScoringTemplate,
  templateColumns,
  saveScoringTemplateCore,
  applyTemplateToOpenRolesCore,
} from "@ats/requisitions/server";
