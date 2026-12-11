// SHIM: remove in Phase 8 — the offer check's JSON shape is in @ats/db/server
// (json-types/offer-check.ts); overallVerdict moved to @ats/offers/shared.
export { OFFER_CHECK_VERDICTS, OfferCheckItem } from "@ats/db/server";
export type { OfferCheckVerdict, OfferCheck } from "@ats/db/server";
export { overallVerdict } from "@ats/offers/shared";
