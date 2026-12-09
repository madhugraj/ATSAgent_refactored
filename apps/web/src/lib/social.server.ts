// SHIM: remove in Phase 8 — moved verbatim to @ats/candidates/server (map §4 L3).
import "../server/candidates/identity-effects.server"; // registers the intake identity port
export {
  fetchGithubSignal,
  fetchLinkedinSignal,
  fetchWritingSignal,
  blendSocial,
} from "@ats/candidates/server";
export type { SocialSignal } from "@ats/candidates/server";
