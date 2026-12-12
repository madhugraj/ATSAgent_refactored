// SHIM: remove in Phase 8 — one-pipeline split on arrival (sync 0d8455a,
// ruling 37): the one-live-pipeline rule is @ats/pipeline, the duplicate-role
// check is @ats/requisitions (role-twins.server).
export {
  ACTIVE_STAGES,
  CLOSE_WITH_ROLE,
  ROLE_CLOSED_REASON,
  activeElsewhere,
  type ActiveElsewhere,
} from "@ats/pipeline/server";
export { openRoleWithSameTitle, roleKey } from "@ats/requisitions/server";
