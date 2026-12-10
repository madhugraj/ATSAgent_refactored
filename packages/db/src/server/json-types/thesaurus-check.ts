/**
 * The thesaurus background check's evidence (thesaurus label check_signals
 * JSON). Pure type. Moved here (A1, depcruise-true-count.md) so the schema's
 * `$type<…>` stops importing app code; apps/web/src/lib/thesaurus-confidence.ts
 * re-exports it.
 */
export type CheckSignals = {
  web?: {
    standard: boolean;
    category: "skill" | "experience" | "not_searchable";
    otherMeanings: string[];
  };
  pool?: { fullCvs: number; abbrOnlyCvs: number; similarity: number | null };
  jdMentions?: number;
  review?: { rated: number; goodRate: number; baseRate: number } | null;
};
