/**
 * The offer check's verdict roll-up (pure; moved from apps/web lib/offer-check.ts
 * with the offers package, as its SHIM comment planned). The check's JSON shape
 * lives in @ats/db (json-types/offer-check.ts); only types are imported here.
 */
import type { OfferCheckItem, OfferCheckVerdict } from "@ats/db/server";

/** The worst verdict wins: a fix outranks counsel, counsel outranks a pass (pure). */
export function overallVerdict(items: Pick<OfferCheckItem, "verdict">[]): OfferCheckVerdict {
  if (items.some((i) => i.verdict === "fix_needed")) return "fix_needed";
  if (items.some((i) => i.verdict === "needs_counsel")) return "needs_counsel";
  return "pass";
}
