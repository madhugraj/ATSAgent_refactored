/**
 * The app's registrations for @ats/matching (Phase 6 matching move). Registers
 * at load; imported by boot.ts and the voice worker entry, and by tests that
 * capture candidates without boot.
 *  - V6: the kernel claim-verification port (capture verifies a new CV's claims).
 *  - V5: candidate.captured -> score the new application (capture's background
 *    match), best-effort as before.
 *  - Ruling 31: the app-side 9b matching shadow as matching's shadow hook, and
 *    the 9c "on" path as its serve hook.
 *  - 9c: the analytics-ml caller for selection parity (bias.server).
 */
import { onDomainEvent, registerClaimVerificationPort } from "@ats/kernel/server";
import {
  registerMatchServeHook,
  registerMatchShadowHook,
  registerSelectionParityHook,
  scoreUnscored,
  verifyClaims,
} from "@ats/matching/server";
import { markWired } from "./boot-wired";
import { serviceConfig } from "./server/service-mode";

let wired = false;
/**
 * Explicit registration (called by boot.ts / the voice worker): a called named
 * import cannot be tree-shaken from the production build, unlike a bare
 * side-effect import. Idempotent; also runs at load for direct importers (tests).
 */
export function wireMatchingPorts(): void {
  if (wired) return;
  wired = true;
  markWired("matching-ports");
  registerClaimVerificationPort((input) => verifyClaims(input));

  onDomainEvent("candidate.captured", async (e) => {
    const requisitionId = e.payload?.["requisitionId"];
    if (typeof requisitionId !== "string" || !requisitionId) return;
    await scoreUnscored({ orgId: e.orgId, requisitionId, limit: 1 });
  });

  registerMatchShadowHook(async (features, tsScores) => {
    const { shadowMatchCompare } = await import("./server/matching/shadow");
    return shadowMatchCompare(features, tsScores as Parameters<typeof shadowMatchCompare>[1]);
  });
  // Null (no call, the shadow above runs) unless MATCHING_SERVICE_MODE=on.
  registerMatchServeHook((features, tsScores) => {
    if (serviceConfig("matching-ml").mode !== "on") return null;
    return import("./server/matching/shadow").then(({ matchServe }) =>
      matchServe(features, tsScores),
    );
  });
  // Returns the TS result without a call while analytics-ml is off.
  registerSelectionParityHook((orgId, pairs, ts) => {
    if (serviceConfig("analytics-ml").mode === "off") return Promise.resolve(ts);
    return import("./server/analytics/shadow").then(({ selectionParityService }) =>
      selectionParityService(orgId, pairs, ts),
    );
  });
}

wireMatchingPorts();
