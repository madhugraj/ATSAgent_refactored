/**
 * Match reviews (docs/match-evaluation-plan.md §4.2, §5): the fixed answers a
 * recruiter can give about one matching result, and the review form built from
 * this JD and this CV. Pure and shared by the server and the review sheet, so
 * the same answer always means the same thing to the system.
 *
 * A review judges the AI only. It never moves a candidate: Shortlist, Hold,
 * Reject and Override stay the hiring decision.
 */

export type ReviewSubject = "pipeline_score" | "pool_rank" | "unsurfaced";
export type ReviewLayer = "parse" | "retrieval" | "scoring" | "rank";
export type Verdict = "up" | "down";

/** "What's wrong?" — the first question after a thumbs down. */
export const ISSUES = [
  { key: "wrong", label: "Shouldn't be in the results", layers: ["retrieval"] },
  { key: "score", label: "Score is off", layers: ["scoring", "rank"] },
  { key: "parse", label: "CV was misread", layers: ["parse"] },
  { key: "other", label: "Something else", layers: [] },
] as const satisfies readonly { key: string; label: string; layers: readonly ReviewLayer[] }[];
export type IssueKey = (typeof ISSUES)[number]["key"];

/** The CV fields a reviewer can mark as read wrong. */
export const PARSE_FIELDS = [
  { key: "experience_years", label: "Total experience" },
  { key: "current_employer", label: "Current employer" },
  { key: "location", label: "Location" },
  { key: "education", label: "Education" },
  { key: "skills", label: "Skills read" },
] as const;
export type ParseFieldKey = (typeof PARSE_FIELDS)[number]["key"];

/** Why a CV that is shown should not be (answer "no"). */
export const NOT_BELONG_REASONS = [
  { key: "wrong_role", label: "Wrong kind of role" },
  { key: "wrong_level", label: "Wrong seniority" },
  { key: "misses_must", label: "Misses a must-have" },
  { key: "location_rtw", label: "Location or right to work" },
] as const;
/** Why a good CV was never shown (answer "yes" on a CV the agents missed). */
export const MISSED_REASONS = [
  { key: "glossary", label: "A term wasn't recognised" },
  { key: "misread", label: "CV was misread" },
  { key: "filter", label: "Filter too strict" },
  { key: "cutoff", label: "Ranked just below the cutoff" },
  { key: "unknown", label: "Don't know" },
] as const;

export type ReviewOption = { value: string; label: string };
const opts = (pairs: [string, string][]): ReviewOption[] =>
  pairs.map(([value, label]) => ({ value, label }));

export const FIELD_OPTIONS = opts([
  ["correct", "Correct"],
  ["wrong", "Wrong"],
]);
export const BELONGS_OPTIONS = opts([
  ["yes", "Yes, it belongs"],
  ["no", "No"],
  ["unsure", "Can't tell from the CV"],
]);
export const REQUIREMENT_OPTIONS = opts([
  ["met", "Met"],
  ["partial", "Partial"],
  ["missing", "Missing"],
]);
export const PART_OPTIONS = opts([
  ["too_low", "Too low"],
  ["right", "Right"],
  ["too_high", "Too high"],
]);
export const GAP_OPTIONS = opts([
  ["present", "Yes, it's there"],
  ["absent", "No, missing"],
]);
/** A CV that was not shown can only have been placed too low, or be fine where it is. */
export const MISSED_RANK_OPTIONS = opts([
  ["too_low", "It should rank higher"],
  ["right", "Its place is fine"],
]);
export const RANK_OPTIONS = opts([
  ["too_high", "Too high"],
  ["right", "About right"],
  ["too_low", "Too low"],
]);

export type ReviewItem = {
  layer: ReviewLayer;
  /** experience_years · belongs · req:<hash> · dim:<key> · gap:<hash> · rank */
  key: string;
  label: string;
  /** Short line under the label: kind, weight, the AI's evidence. */
  detail: string | null;
  /** What the AI said, shown beside the choices; stored as ai_value. */
  ai: string | null;
  options: ReviewOption[];
  /** Answers that must point at a CV line (unless they agree with the AI). */
  citeFor: string[];
  /** Answers that take a reason code, with the codes allowed. */
  reasonsFor: Record<string, { key: string; label: string }[]>;
  /** How sure the system is of this item, 0–1 (plan §6); the sheet asks the least sure first. */
  confidence?: number | null;
  /** The candidate's own CV lines (claim ids) the AI cited for this item. */
  aiEvidence?: string[];
};

export type ReviewForm = {
  subjectKind: ReviewSubject;
  subjectId: string | null;
  subjectComputedAt: string | null;
  requisitionId: string;
  candidateId: string;
  applicationId: string | null;
  candidateLabel: string;
  /** "JD v3 · 6 requirements · this role's weights" */
  builtFrom: string;
  items: ReviewItem[];
  /** The candidate's CV claims a reviewer can cite. */
  claims: { id: string; label: string; passage: string }[];
  /** This reviewer's earlier verdict and answers on the same subject, if any. */
  mine: {
    reviewId: string;
    verdict: Verdict | null;
    answers: Record<string, { answer: string; reasonCode: string | null; claimId: string | null }>;
  } | null;
};

/** Stable key for a requirement or skill text (FNV-1a, 32-bit, hex). */
export function textKey(text: string): string {
  let h = 0x811c9dc5;
  for (const ch of text.trim().toLowerCase().replace(/\s+/g, " ")) {
    h ^= ch.codePointAt(0)!;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

const BUILTIN_PARTS = [
  { key: "skills", label: "Skills" },
  { key: "experience", label: "Experience" },
  { key: "career", label: "Career history" },
  { key: "impact", label: "Impact & innovation" },
  { key: "education", label: "Education" },
  { key: "social", label: "Social" },
] as const;

export type FormInput = {
  subjectKind: ReviewSubject;
  candidate: Partial<Record<ParseFieldKey, string | number | null>>;
  /** A pipeline match score (match_scores). */
  pipeline?: {
    weights: Partial<Record<string, number>>;
    scores: Partial<Record<string, number>>;
    custom: { key: string; label: string; weight: number; score: number; evidence: string }[];
    missingSkills: string[];
  } | null;
  /** A pool ranking (profile_match_scores) with its requirement ratings. */
  pool?: {
    requirements: {
      requirement: string;
      kind: "must" | "nice" | "dimension";
      verdict: "met" | "partial" | "missing";
      strength?: "demonstrated" | "listed" | "inferred" | null;
      evidence: { passage: string; claimId?: string }[];
    }[];
  } | null;
};

const shortPassage = (s: string) => (s.length > 90 ? `${s.slice(0, 87)}…` : s);

/**
 * The questions for one result, built from this CV and this role's scoring.
 * Parts with weight 0 are left out (they did not count); a CV the agents never
 * showed gets the "why was it missed?" reasons.
 */
export function buildFormItems(input: FormInput): ReviewItem[] {
  const items: ReviewItem[] = [];
  for (const f of PARSE_FIELDS) {
    const v = input.candidate[f.key];
    items.push({
      layer: "parse",
      key: f.key,
      label: f.label,
      detail: null,
      ai: v === null || v === undefined || v === "" ? "Not read" : String(v),
      options: FIELD_OPTIONS,
      citeFor: [],
      reasonsFor: {},
    });
  }
  items.push({
    layer: "retrieval",
    key: "belongs",
    label:
      input.subjectKind === "unsurfaced"
        ? "Should this CV have been in the results for this role?"
        : "Should this CV be in the results for this role?",
    detail: null,
    ai: input.subjectKind === "unsurfaced" ? "Not shown" : "Shown",
    options: BELONGS_OPTIONS,
    citeFor: [],
    reasonsFor:
      input.subjectKind === "unsurfaced"
        ? { yes: [...MISSED_REASONS] }
        : { no: [...NOT_BELONG_REASONS] },
  });
  if (input.pool) {
    for (const r of input.pool.requirements) {
      const kind = r.kind === "must" ? "Must-have" : r.kind === "nice" ? "Nice-to-have" : "Scored";
      const cited = r.evidence[0]?.passage;
      items.push({
        aiEvidence: r.evidence.map((e) => e.claimId).filter((id): id is string => Boolean(id)),
        layer: "scoring",
        key: `req:${textKey(r.requirement)}`,
        label: r.requirement,
        detail: `${kind} · ${cited ? `cites “${shortPassage(cited)}”` : "no CV line cited"}`,
        ai: r.verdict,
        options: REQUIREMENT_OPTIONS,
        citeFor: ["met", "partial"],
        reasonsFor: {},
      });
    }
  }
  if (input.pipeline) {
    const p = input.pipeline;
    for (const part of BUILTIN_PARTS) {
      const weight = p.weights[part.key] ?? 0;
      if (!(weight > 0)) continue;
      items.push({
        layer: "scoring",
        key: `dim:${part.key}`,
        label: part.label,
        detail: `Weight ${weight}%`,
        ai: String(p.scores[part.key] ?? 0),
        options: PART_OPTIONS,
        citeFor: [],
        reasonsFor: {},
      });
    }
    for (const c of p.custom) {
      if (!(c.weight > 0)) continue;
      items.push({
        layer: "scoring",
        key: `dim:custom:${c.key}`,
        label: c.label,
        detail: `Weight ${c.weight}%${c.evidence ? ` · “${shortPassage(c.evidence)}”` : ""}`,
        ai: String(c.score),
        options: PART_OPTIONS,
        citeFor: [],
        reasonsFor: {},
      });
    }
    for (const skill of p.missingSkills) {
      items.push({
        layer: "scoring",
        key: `gap:${textKey(skill)}`,
        label: `The AI says this is missing: ${skill}. Is it in the CV?`,
        detail: null,
        ai: "absent",
        options: GAP_OPTIONS,
        citeFor: ["present"],
        reasonsFor: {},
      });
    }
  }
  items.push({
    layer: "rank",
    key: "rank",
    label:
      input.subjectKind === "unsurfaced"
        ? "This CV was not in the results. Where should it rank?"
        : "Where should this candidate rank?",
    detail: null,
    ai: null,
    options: input.subjectKind === "unsurfaced" ? MISSED_RANK_OPTIONS : RANK_OPTIONS,
    citeFor: [],
    reasonsFor: {},
  });
  return items;
}

export type AnswerInput = {
  layer: ReviewLayer;
  key: string;
  answer: string;
  reasonCode?: string | null | undefined;
  claimId?: string | null | undefined;
  correctedValue?: string | null | undefined;
  note?: string | null | undefined;
};

/** Why an answer can't be saved, or null. The item must come from the form. */
export function answerProblem(item: ReviewItem | undefined, a: AnswerInput): string | null {
  if (!item || item.layer !== a.layer) return "That question is not part of this review.";
  if (!item.options.some((o) => o.value === a.answer))
    return "That answer is not one of the choices.";
  if (a.reasonCode) {
    const allowed = item.reasonsFor[a.answer] ?? [];
    if (!allowed.some((r) => r.key === a.reasonCode)) return "That reason does not fit the answer.";
  }
  return null;
}

/** Whether this answer needs a cited CV line to count. */
export function needsCitation(item: ReviewItem, answer: string): boolean {
  return item.citeFor.includes(answer) && answer !== item.ai;
}

/** Answers faster than this are marked low-effort (plan §8). */
export const LOW_EFFORT_MS = 5000;

/**
 * How much an answer counts, 0–1 (plan §8): a correction that needs a CV line
 * and has none counts for nothing; a rushed review counts half.
 */
export function answerWeight(o: {
  needsCitation: boolean;
  cited: boolean;
  durationMs: number | null;
}): number {
  if (o.needsCitation && !o.cited) return 0;
  if (o.durationMs !== null && o.durationMs < LOW_EFFORT_MS) return 0.5;
  return 1;
}

/** A recruiter override, read as a verdict on the AI's recommendation. */
export function verdictFromOverride(
  ai: "select" | "reject" | "hold" | null,
  override: "select" | "reject" | "hold",
): Verdict {
  return ai === override ? "up" : "down";
}

/** A shortlist decision, read as a verdict on the pool ranking (hold says neither). */
export function verdictFromShortlist(
  decision: "shortlisted" | "rejected" | "held" | null,
): Verdict | null {
  return decision === "shortlisted" ? "up" : decision === "rejected" ? "down" : null;
}

/**
 * Whether an answer disagrees with the AI (plan §8): a field read wrong, a CV
 * that should not be shown (or should have been), a part or rank that is off,
 * a requirement rated differently, a skill the AI missed that is there.
 */
export function isDispute(
  layer: ReviewLayer,
  key: string,
  answer: string,
  ai: string | null,
): boolean {
  if (layer === "parse") return answer === "wrong";
  if (key === "belongs") return ai === "Not shown" ? answer === "yes" : answer === "no";
  if (key.startsWith("req:")) return answer !== ai;
  if (key.startsWith("gap:")) return answer === "present";
  return answer !== "right";
}

/**
 * A review Aditi filled in from what the person said in chat (plan §7.4). It is
 * only a proposal: the person opens the review sheet with these answers, checks
 * them and presses Save. What Aditi proposed is kept beside what was saved so
 * how well she understood people can be measured.
 */
export type ReviewDraft = {
  requisitionId: string;
  candidateId: string;
  subjectKind: ReviewSubject;
  candidateLabel: string;
  answers: AnswerInput[];
};

/** A result Aditi listed in chat, which the person can rate there. */
export type ChatReviewTarget = {
  requisitionId: string;
  candidateId: string;
  subjectKind: ReviewSubject;
  label: string;
};

/** What a copilot answer carries for match reviews (copilot_messages.review). */
export type CopilotReview = {
  targets?: ChatReviewTarget[];
  draft?: ReviewDraft;
};

/** Questions whose stored answer carries no label of its own. */
const KEY_LABEL: Record<string, string> = {
  rank: "Where should this candidate rank?",
  belongs: "Should this CV be in the results for this role?",
  experience_years: "Years of experience",
};

/** The question an answer was given to, in plain words. */
export function questionLabel(key: string, label: string | null | undefined): string {
  return label ?? KEY_LABEL[key] ?? key;
}

/** A stored answer code in plain words ("too_high" → "too high"). */
export function answerWords(answer: string): string {
  return answer.replace(/_/g, " ");
}

/**
 * An answer that contradicts verified evidence (plan §8): it says a
 * requirement is missing when the AI rated it met or partial citing a line
 * that is this candidate's own claim. It weighs 0 until an admin upholds it.
 */
export function contradictsEvidence(
  item: Pick<ReviewItem, "layer" | "key" | "ai" | "aiEvidence">,
  answer: string,
  candidateClaims: Set<string>,
): boolean {
  if (item.layer !== "scoring" || !item.key.startsWith("req:") || answer !== "missing")
    return false;
  if (item.ai !== "met" && item.ai !== "partial") return false;
  return (item.aiEvidence ?? []).some((id) => candidateClaims.has(id));
}
