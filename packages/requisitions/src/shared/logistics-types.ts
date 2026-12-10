/**
 * The logistics inputs a role and a candidate give the logistics check
 * (matching's logistics.ts). Moved here with the role/candidate pay context
 * (ruling 30): @ats/requisitions builds them and sits below matching, so the
 * types live with the builder; logistics.ts re-exports them.
 */
import type { ExchangeRate, Money, PayTerms, PayZone } from "./pay-terms";

export type LogisticsCandidate = {
  /** The date they said they could join (YYYY-MM-DD), from the screening call or TA. */
  earliestJoining?: string | null | undefined;
  /** Expected pay as said, with its currency and basis (docs/pay-terms-plan.md). */
  expectedPay?: Money | null | undefined;
  /** Where they are, resolved to the organisation's pay zones (null: not known). */
  place?: { zone: string | null; region: string | null } | null | undefined;
  noticePeriodDays?: number | null | undefined;
  currentCtc?: number | null | undefined;
  expectedCtc?: number | null | undefined;
  location?: string | null | undefined;
  preferredLocations?: string[] | null | undefined;
  willingToRelocate?: boolean | null | undefined;
  workAuthorization?: string | null | undefined;
};

export type LogisticsRequisition = {
  ctcBandMin?: number | null | undefined;
  ctcBandMax?: number | null | undefined;
  budgetCtc?: number | null | undefined;
  maxNoticePeriodDays?: number | null | undefined;
  locations?: string[] | null | undefined;
  workAuthorizationRequired?: string | null | undefined;
  /** The role's pay terms, zone and the organisation's rates (Phase 3). */
  pay?:
    | {
        terms: PayTerms;
        zone: PayZone | null;
        rates: ExchangeRate[];
        reportingCurrency: string;
        farAbovePct: number;
        now: Date;
      }
    | null
    | undefined;
  /** The date the role is needed by (YYYY-MM-DD). */
  neededBy?: string | null | undefined;
  /** Who is pooled for this role: its zone and region and the region's rule. */
  pool?:
    | {
        rule: "same_zone" | "same_region" | "entity_countries" | "global_remote";
        zone: string | null;
        region: string | null;
      }
    | null
    | undefined;
};
