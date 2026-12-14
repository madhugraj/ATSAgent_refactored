/**
 * Which hiring-journey step each live candidate is in, and what that makes of the
 * later steps (Interviews → Hiring decision → Offer → Pre-onboarding & joining).
 * A step is current while someone is in it, done once someone has passed it and
 * nobody is left in it, and to come otherwise. Pure — unit-tested in
 * scripts/journey-steps.test.ts.
 */

export type CandidateStep = "interviews" | "decision" | "offer" | "joining";

export const CANDIDATE_STEPS: CandidateStep[] = ["interviews", "decision", "offer", "joining"];

export type CandidateFacts = {
  stage: string;
  /** Statuses of the candidate's offers. */
  offers: string[];
  /** Status of the latest hiring-decision request, if one was asked. */
  decision: string | null;
  /** Highest round level held (interview completed), 0 when none. */
  heldLevel: number;
  /** The role's final planned round level. */
  finalLevel: number;
};

const ROUNDS = new Set(["l1", "l2", "l3"]);
const JOINING = new Set(["offer_released", "offer_accepted", "hired", "joining_deferred"]);
const LIVE_OFFER = new Set(["draft", "pending_hr", "pending_cbo", "approved", "countered"]);

/** The step this candidate is in now; "joined" when they have joined; null when stopped. */
export function candidateStep(f: CandidateFacts): CandidateStep | "joined" | null {
  if (f.stage === "joined") return "joined";
  if (JOINING.has(f.stage) || f.offers.some((s) => s === "released" || s === "accepted"))
    return "joining";
  if (
    f.stage === "offer_pending" ||
    f.stage === "offer" ||
    f.offers.some((s) => LIVE_OFFER.has(s)) ||
    (ROUNDS.has(f.stage) && f.decision === "approved")
  )
    return "offer";
  if (!ROUNDS.has(f.stage)) return null;
  return f.heldLevel >= f.finalLevel && f.finalLevel > 0 ? "decision" : "interviews";
}

/** Each later step's state from where the candidates are. */
export function laterStepStates(
  where: (CandidateStep | "joined" | null)[],
): Record<CandidateStep, { state: "done" | "current" | "todo"; here: number }> {
  const order = [...CANDIDATE_STEPS, "joined"] as const;
  const out = {} as Record<CandidateStep, { state: "done" | "current" | "todo"; here: number }>;
  for (const [i, step] of CANDIDATE_STEPS.entries()) {
    const here = where.filter((w) => w === step).length;
    const passed = where.some((w) => w !== null && order.indexOf(w) > i);
    out[step] = { here, state: here ? "current" : passed ? "done" : "todo" };
  }
  return out;
}
