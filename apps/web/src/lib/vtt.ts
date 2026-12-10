// SHIM: remove in Phase 8 — parseVtt moved to @ats/std/shared (runbook V7);
// TranscriptSegment lives in @ats/db/server (json-types/vtt.ts).
export type { TranscriptSegment } from "@ats/db/server";
export * from "@ats/std/shared";
