/**
 * The candidate-merge undo snapshot (candidate_merges.undo_snapshot). Sync
 * 60c03b7: the shape lives here, not in apps/web/src/server/candidates/
 * identity.server.ts, so the schema's `$type<…>` reference stops importing
 * app code (fix S7). identity.server.ts keeps an identical local copy until
 * it is re-pointed at this one.
 */
import type { candidateIdentityKeys, candidates } from "../schema";

export type MergeUndoSnapshot = {
  absorbed: typeof candidates.$inferSelect;
  /** Full pre-merge rows of children the merge re-pointed to the survivor. */
  repointed: { table: string; row: Record<string, unknown> }[];
  /** Full rows of children the merge deleted outright (same-requisition duplicates). */
  deleted: { table: "applications"; row: Record<string, unknown> }[];
  /** Key rows that moved from the absorbed candidate to the survivor. */
  keys: { keyType: (typeof candidateIdentityKeys.$inferSelect)["keyType"]; keyValue: string }[];
};
