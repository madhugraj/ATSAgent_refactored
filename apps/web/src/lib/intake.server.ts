// SHIM: remove in Phase 8 — moved verbatim to @ats/candidates/server (map §4 L3).
import { wireCandidateIdentityEffects } from "../server/candidates/identity-effects.server"; // registers the intake identity port (called below: a bare import is tree-shaken)
export {
  parseCv,
  ingestCandidate,
  storeResumeFile,
  labelCvCost,
  ParsedCvSchema,
  withComputedExperience,
} from "@ats/candidates/server";

wireCandidateIdentityEffects();
export type { ParsedCv, IngestResult } from "@ats/candidates/server";
