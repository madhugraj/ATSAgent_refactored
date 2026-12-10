/**
 * Pay context for matching and the screening call (docs/pay-terms-plan.md, Phase 3):
 *  - a role's pay terms, zone, pooling and the organisation's rates, for the
 *    logistics check;
 *  - a candidate's latest stated details for one application (the screening
 *    call or TA, newer than the CV) and where they are, resolved to a pay zone;
 *  - pay figures recorded as said, with the derived pay and reporting values.
 * Every query carries the organisation predicate (AGENTS.md).
 */
import { and, desc, eq } from "drizzle-orm";

import { compensationDetails, organizations, payFigures, requisitions } from "../../drizzle/schema";
import { db } from "../server/db";
import { conventionsOf, convert } from "@ats/requisitions/shared";
import { Money, type PayBasis } from "./pay-terms";
import { ratesOf, roleContext } from "@ats/requisitions/server";

// The role/candidate half moved to @ats/requisitions/server (ruling 30); the
// offer half below stays until the offers move. Re-exported for importers.
export {
  candidateLogistics,
  placeOf,
  roleContext,
  roleLogistics,
  termsOf,
  type RoleContext,
} from "@ats/requisitions/server";

/**
 * Record pay figures as said, with what they come to in the role's pay currency
 * and the organisation's reporting currency (or why they could not be derived).
 * HR-only rows; named for the candidate so erasure cascades.
 */
export async function recordPayFigures(
  orgId: string,
  app: { id: string; candidateId: string; requisitionId: string },
  figures: { figure: "current_fixed" | "current_variable" | "expected"; money: Money }[],
  source: string,
  now = new Date(),
): Promise<void> {
  if (!figures.length) return;
  const [r] = await db
    .select()
    .from(requisitions)
    .where(and(eq(requisitions.id, app.requisitionId), eq(requisitions.orgId, orgId)))
    .limit(1);
  if (!r) return;
  const ctx = await roleContext(orgId, r);
  const c = conventionsOf(ctx.terms, ctx.zone);
  for (const f of figures) {
    const pay = convert(
      f.money,
      { currency: ctx.terms.currency, basis: ctx.terms.basis },
      c,
      ctx.rates,
      now,
    );
    const rep = convert(
      f.money,
      { currency: ctx.reportingCurrency, basis: "annual" as PayBasis },
      c,
      ctx.rates,
      now,
    );
    await db.insert(payFigures).values({
      orgId,
      ownerType: "application",
      ownerId: app.id,
      figure: f.figure,
      amount: String(f.money.amount),
      currency: f.money.currency,
      payBasis: f.money.basis,
      gross: f.money.gross,
      paymentsPerYear: f.money.paymentsPerYear,
      includes: f.money.includes,
      saidAs: f.money.saidAs || null,
      currencyAssumed: f.money.currencyAssumed,
      source,
      payAmount: pay.ok ? String(pay.money.amount) : null,
      payCurrency: pay.ok ? pay.money.currency : null,
      reportingAmount: rep.ok ? String(rep.money.amount) : null,
      reportingCurrency: rep.ok ? rep.money.currency : null,
      rate:
        pay.ok && pay.rate
          ? { rate: pay.rate.rate, source: pay.rate.source, at: pay.rate.at }
          : null,
      refusal: pay.ok ? null : pay.refusal,
      candidateId: app.candidateId,
    });
  }
}

/* ------------------------------------------------------------ offers (Phase 4) */

/** A contract's last day: the joining date plus its length in months (pure). */
export function contractEndOf(joiningDate: string | null, months: number | null): string | null {
  if (!joiningDate || !months) return null;
  const d = new Date(`${joiningDate}T00:00:00Z`);
  const day = d.getUTCDate();
  d.setUTCMonth(d.getUTCMonth() + months, 1);
  // Same day of month where it exists, else the month's last day; the day before.
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

/** The terms an offer for this application is written in (from its requisition). */
export async function offerTermsFor(
  orgId: string,
  applicationId: string,
  joiningDate: string | null,
): Promise<{
  currency: string;
  payBasis: string;
  kindOfWork: string;
  contractEnd: string | null;
}> {
  const { applications } = await import("../../drizzle/schema");
  const [r] = await db
    .select({
      currency: requisitions.payCurrency,
      basis: requisitions.payBasis,
      kind: requisitions.kindOfWork,
      months: requisitions.contractMonths,
    })
    .from(applications)
    .innerJoin(requisitions, eq(requisitions.id, applications.requisitionId))
    .where(and(eq(applications.id, applicationId), eq(applications.orgId, orgId)))
    .limit(1);
  if (!r) throw new Error("Application not found");
  const contract = r.kind === "fixed_term" || r.kind === "contract_hourly";
  return {
    currency: r.currency,
    payBasis: r.basis,
    kindOfWork: r.kind,
    contractEnd: contract ? contractEndOf(joiningDate, r.months) : null,
  };
}

/**
 * Fix the offer's exchange rate to the reporting currency at approval: the
 * reporting view of this offer never moves afterwards. Same currency: the
 * amount itself. No usable rate: left empty (reports say so) — never guessed.
 */
export async function lockOfferRate(orgId: string, offerId: string, now = new Date()) {
  const { offers } = await import("../../drizzle/schema");
  const [o] = await db
    .select()
    .from(offers)
    .where(and(eq(offers.id, offerId), eq(offers.orgId, orgId)))
    .limit(1);
  if (!o || o.rateLockedAt) return;
  const [org] = await db
    .select({ currency: organizations.currency })
    .from(organizations)
    .where(eq(organizations.id, orgId))
    .limit(1);
  const reporting = org?.currency && /^[A-Z]{3}$/.test(org.currency) ? org.currency : "INR";
  // The role's own hours and zone convert an hourly or monthly offer to a year.
  const { applications } = await import("../../drizzle/schema");
  const [r] = await db
    .select()
    .from(applications)
    .innerJoin(requisitions, eq(requisitions.id, applications.requisitionId))
    .where(and(eq(applications.id, o.applicationId), eq(applications.orgId, orgId)))
    .limit(1);
  const ctx = r ? await roleContext(orgId, r.requisitions) : null;
  const out = convert(
    Money.parse({
      amount: Number(o.offeredCtc),
      currency: o.currency,
      basis: o.payBasis,
      gross: true,
    }),
    { currency: reporting, basis: "annual" },
    conventionsOf(ctx?.terms ?? null, ctx?.zone ?? null),
    ctx?.rates ?? (await ratesOf(orgId)),
    now,
  );
  await db
    .update(offers)
    .set({
      reportingCurrency: reporting,
      reportingAmount: out.ok ? String(out.money.amount) : null,
      rate: out.ok
        ? out.rate
          ? { rate: out.rate.rate, source: out.rate.source, at: out.rate.at }
          : null
        : null,
      rateLockedAt: now,
    })
    .where(and(eq(offers.id, offerId), eq(offers.orgId, orgId)));
}
