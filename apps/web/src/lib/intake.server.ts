// SHIM: remove in Phase 8 — moved verbatim to @ats/candidates/server (map §4 L3).
import "../server/candidates/identity-effects.server"; // registers the intake identity port
export { parseCv, ingestCandidate, storeResumeFile, labelCvCost } from "@ats/candidates/server";
export type { ParsedCv, IngestResult } from "@ats/candidates/server";
