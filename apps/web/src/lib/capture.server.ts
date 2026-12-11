// SHIM: remove in Phase 8 — moved verbatim to @ats/candidates/server (map §4 L3).
import { wireCandidateIdentityEffects } from "../server/candidates/identity-effects.server"; // registers the intake identity port (called below: a bare import is tree-shaken)
export {
  cleanRoleTitle,
  orgForCaptureToken,
  DISTRIBUTION_TOKEN_MESSAGE,
  distributionTokenOf,
  orgForDistributionToken,
  capture,
} from "@ats/candidates/server";

wireCandidateIdentityEffects();
export type { CaptureKind, CaptureInput, CaptureResult } from "@ats/candidates/server";
