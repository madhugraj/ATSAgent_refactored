/**
 * The app's registrations for @ats/matching (Phase 6 matching move). Registers
 * at load; imported by boot.ts and the voice worker entry, and by tests that
 * capture candidates without boot.
 *  - V6: the kernel claim-verification port (capture verifies a new CV's claims).
 *  - V5: candidate.captured -> score the new application (capture's background
 *    match), best-effort as before.
 *  - Ruling 31: the app-side 9b matching shadow as matching's shadow hook.
 */
import { onDomainEvent, registerClaimVerificationPort } from "@ats/kernel/server";
import { registerMatchShadowHook, scoreUnscored, verifyClaims } from "@ats/matching/server";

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
