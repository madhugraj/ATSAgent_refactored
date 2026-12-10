/**
 * Registers the approved labour rules for @ats/org's orgContextFor through the
 * kernel labour-rules port (V3, map §11 ruling 20: packages never import the
 * app). Registers at load; imported by the composition roots (boot.ts and the
 * voice worker entry), so every production path that reached the old direct
 * import is wired. Not imported from the org-context shim: that would close
 * app-side import cycles. The labour-policy module is loaded lazily on first call, exactly as
 * the old dynamic import did. Moves to @ats/offers in Phase 6.
 */
import { registerLabourRulesPort } from "@ats/kernel/server";

registerLabourRulesPort(async (orgId) => {
  const { approvedRuleLines } = await import("./labour-policy.server");
  return approvedRuleLines(orgId);
});
