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
import { markWired } from "../boot-wired";

let wired = false;
/**
 * Explicit registration (called by boot.ts / the voice worker): a called named
 * import cannot be tree-shaken from the production build, unlike a bare
 * side-effect import. Idempotent; also runs at load for direct importers (tests).
 */
export function wireLabourRulesPort(): void {
  if (wired) return;
  wired = true;
  markWired("labour-rules-port");
  registerLabourRulesPort(async (orgId) => {
    const { approvedRuleLines } = await import("@ats/offers/server");
    return approvedRuleLines(orgId);
  });
}

wireLabourRulesPort();
