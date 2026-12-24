/**
 * Match evaluation, phase 4 (docs/match-evaluation-plan.md §8–§10), pure:
 * the genuineness checks a review batch carries for the admin, and the fix
 * proposals weighted answers suggest. No database, no AI.
 */
import { isDispute, type ReviewLayer } from "./match-review";

export type CheckCadence = "dynamic" | "weekly" | "fortnightly";
export const CADENCES: { value: CheckCadence; label: string }[] = [
  { value: "dynamic", label: "When 100 new answers are in, or weekly" },
  { value: "weekly", label: "Weekly" },
  { value: "fortnightly", label: "Every two weeks" },
];
const DAY = 86_400_000;
export const DYNAMIC_ANSWERS = 100;

/** Whether a new batch is due (plan §10.1). */
export function batchDue(o: {
  cadence: CheckCadence;
  lastBatchAt: Date | null;
  firstUnbatchedAt: Date | null;
  unbatched: number;
  now: Date;
}): boolean {
  if (o.unbatched === 0) return false;
  const since = o.lastBatchAt ?? o.firstUnbatchedAt ?? o.now;
  const days = (o.now.getTime() - since.getTime()) / DAY;
  if (o.cadence === "dynamic") return o.unbatched >= DYNAMIC_ANSWERS || days >= 7;
  return days >= (o.cadence === "weekly" ? 7 : 14);
}

export type BatchAnswer = {
  id: string;
  reviewId: string;
  reviewer: string | null;
  subject: string;
  layer: ReviewLayer;
  key: string;
  answer: string;
  ai: string | null;
  weight: number;
  /** Says "missing" against the AI's cited CV line, not yet resolved. */
  contradicts?: boolean;
};

export type BatchStats = {
  answers: number;
  counted: number;
  notCounted: number;
  lowEffort: number;
  lowEffortShare: number;
  reviewers: number;
  disputeRate: number;
  /** Two reviewers answering the same question on the same result. */
  overlap: { pairs: number; agreed: number };
  /** Reviewers whose dispute rate is far from the median reviewer's (10+ answers, 3+ reviewers). */
  outliers: { reviewer: string; answers: number; disputeRate: number; othersRate: number }[];
  /** Answers that contradict the AI's cited CV line, waiting for an admin. */
  contradictions?: number;
  /** Answers worth a look: from outlier reviewers, rushed, or contradicting cited evidence. */
  flagged: string[];
};

export const OUTLIER_GAP = 0.35;
export const OUTLIER_MIN = 10;

/** The genuineness checks for one batch (plan §8, §10.1). */
export function batchStats(rows: BatchAnswer[]): BatchStats {
  const disputed = (a: BatchAnswer) => isDispute(a.layer, a.key, a.answer, a.ai);
  const counted = rows.filter((r) => r.weight > 0);
  const lowEffort = rows.filter((r) => r.weight > 0 && r.weight < 1);
  const reviewers = new Map<string, BatchAnswer[]>();
  for (const r of counted)
    if (r.reviewer) reviewers.set(r.reviewer, [...(reviewers.get(r.reviewer) ?? []), r]);
  const rate = (xs: BatchAnswer[]) => (xs.length ? xs.filter(disputed).length / xs.length : 0);
  // Unusual against the median reviewer, and only with three or more to compare.
  const measured = [...reviewers].filter(([, mine]) => mine.length >= OUTLIER_MIN);
  const outliers: BatchStats["outliers"] = [];
  const typical = median(measured.map(([, xs]) => rate(xs)));
  if (measured.length >= 3)
    for (const [reviewer, mine] of measured) {
      const a = rate(mine);
      const b = typical;
      if (Math.abs(a - b) >= OUTLIER_GAP)
        outliers.push({ reviewer, answers: mine.length, disputeRate: r2(a), othersRate: r2(b) });
    }
  const same = new Map<string, Map<string, string>>();
  for (const r of counted) {
    if (!r.reviewer) continue;
    const k = `${r.subject}|${r.layer}|${r.key}`;
    const m = same.get(k) ?? new Map<string, string>();
    m.set(r.reviewer, r.answer);
    same.set(k, m);
  }
  let pairs = 0;
  let agreed = 0;
  for (const m of same.values()) {
    const v = [...m.values()];
    for (let i = 0; i < v.length; i++)
      for (let j = i + 1; j < v.length; j++) {
        pairs++;
        if (v[i] === v[j]) agreed++;
      }
  }
  const out = new Set(outliers.map((o) => o.reviewer));
  const flagged = rows
    .filter(
      (r) => (r.reviewer && out.has(r.reviewer)) || (r.weight > 0 && r.weight < 1) || r.contradicts,
    )
    .map((r) => r.id);
  return {
    answers: rows.length,
    counted: counted.length,
    notCounted: rows.length - counted.length,
    lowEffort: lowEffort.length,
    lowEffortShare: rows.length ? r2(lowEffort.length / rows.length) : 0,
    // Everyone who answered, including answers that do not count yet.
    reviewers: new Set(rows.map((r) => r.reviewer).filter(Boolean)).size,
    contradictions: rows.filter((r) => r.contradicts).length,
    disputeRate: r2(rate(counted)),
    overlap: { pairs, agreed },
    outliers,
    flagged,
  };
}

/* --------------------------------------------------------------- proposals */

export type ProposalAnswer = {
  requisitionId: string;
  reviewId: string;
  layer: ReviewLayer;
  key: string;
  answer: string;
  ai: string | null;
  aiLabel: string | null;
  weight: number;
  /** The CV line a correction cites: its raw value, when there is one. */
  cited: string | null;
  reasonCode: string | null;
};

export type Proposal = {
  kind: "glossary_term" | "requirement_rule" | "weight_change" | "parse_issue";
  requisitionId: string | null;
  dedupeKey: string;
  title: string;
  status: "open" | "locked";
  detail: Record<string, unknown>;
  evidence: Record<string, unknown>;
};

export const RULE_MIN_ANSWERS = 15;
export const RULE_AGREEMENT = 0.75;
export const GLOSSARY_MIN_REVIEWS = 2;
export const WEIGHT_MIN_ANSWERS = 50;
export const PARSE_MIN = 3;

const GAP_LABEL = /^The AI says this is missing: (.+)\. Is it in the CV\?$/;
const norm = (t: string) =>
  t
    .toLowerCase()
    .replace(/[^\p{L}\p{N}+#.]+/gu, " ")
    .trim();

/** The term a gap or requirement question is about. */
export function termOf(key: string, label: string | null): string | null {
  if (!label) return null;
  if (key.startsWith("gap:")) return GAP_LABEL.exec(label)?.[1]?.trim() ?? null;
  if (key.startsWith("req:")) return label.trim();
  return null;
}

/** Fix proposals from weighted answers (plan §9). Nothing here applies a change. */
export function proposeFixes(rows: ProposalAnswer[]): Proposal[] {
  const out: Proposal[] = [];
  const counted = rows.filter((r) => r.weight > 0);

  // Glossary: reviewers cite a CV line for something the AI called missing,
  // in other words than the requirement's — a term the vocabulary lacks.
  const pairs = new Map<
    string,
    { label: string; term: string; reviews: Set<string>; roles: Set<string> }
  >();
  for (const r of counted) {
    if (!r.cited || !(r.key.startsWith("gap:") || r.key.startsWith("req:"))) continue;
    if (!isDispute(r.layer, r.key, r.answer, r.ai)) continue;
    const label = termOf(r.key, r.aiLabel);
    if (!label || label.length > 200) continue;
    const term = r.cited.trim().slice(0, 80);
    if (term.length < 2 || norm(term) === norm(label) || norm(label).includes(norm(term))) continue;
    const k = `${norm(label)}|${norm(term)}`;
    const p = pairs.get(k) ?? { label, term, reviews: new Set(), roles: new Set() };
    p.reviews.add(r.reviewId);
    p.roles.add(r.requisitionId);
    pairs.set(k, p);
  }
  for (const [k, p] of pairs)
    if (p.reviews.size >= GLOSSARY_MIN_REVIEWS)
      out.push({
        kind: "glossary_term",
        requisitionId: p.roles.size === 1 ? [...p.roles][0]! : null,
        dedupeKey: k,
        title: `Teach the glossary that “${p.term}” means “${p.label}”`,
        status: "open",
        detail: { label: p.label, term: p.term },
        evidence: { reviews: p.reviews.size, roles: p.roles.size },
      });

  // Requirement rules: a requirement reviewers often disagree on.
  const reqs = new Map<string, ProposalAnswer[]>();
  for (const r of counted)
    if (r.layer === "scoring" && r.key.startsWith("req:"))
      reqs.set(`${r.requisitionId}|${r.key}`, [
        ...(reqs.get(`${r.requisitionId}|${r.key}`) ?? []),
        r,
      ]);
  for (const [k, xs] of reqs) {
    const w = xs.reduce((s, x) => s + x.weight, 0);
    if (w < RULE_MIN_ANSWERS) continue;
    const agreed = xs
      .filter((x) => !isDispute(x.layer, x.key, x.answer, x.ai))
      .reduce((s, x) => s + x.weight, 0);
    const agreement = agreed / w;
    if (agreement >= RULE_AGREEMENT) continue;
    const said = mostCommon(
      xs
        .filter((x) => isDispute(x.layer, x.key, x.answer, x.ai))
        .map((x) => `${x.ai ?? "?"}→${x.answer}`),
    );
    const label = xs[0]!.aiLabel ?? "this requirement";
    // Which way reviewers correct it: the AI too generous (strict) or too harsh (lenient).
    const rank: Record<string, number> = { missing: 0, partial: 1, met: 2 };
    let down = 0;
    let up = 0;
    for (const x of xs)
      if (isDispute(x.layer, x.key, x.answer, x.ai) && x.ai && x.ai in rank && x.answer in rank) {
        if (rank[x.answer]! < rank[x.ai]!) down += x.weight;
        else up += x.weight;
      }
    const rule: "strict" | "lenient" = down >= up ? "strict" : "lenient";
    out.push({
      kind: "requirement_rule",
      requisitionId: xs[0]!.requisitionId,
      dedupeKey: k,
      title:
        rule === "strict"
          ? `Rate “${label.slice(0, 120)}” as met only when the CV shows it done in the work (reviewers agree with the AI ${Math.round(agreement * 100)}% of the time)`
          : `Let a clearly listed “${label.slice(0, 120)}” count as met (reviewers agree with the AI ${Math.round(agreement * 100)}% of the time)`,
      status: "open",
      detail: { requirement: label, key: xs[0]!.key, rule, mostCommonCorrection: said },
      evidence: { answers: Math.round(w), agreement: r2(agreement) },
    });
  }

  // Weight changes: which score parts reviewers say are too high or too low.
  const byRole = new Map<string, ProposalAnswer[]>();
  for (const r of counted)
    if (
      r.layer === "scoring" &&
      r.key.startsWith("dim:") &&
      (r.answer === "too_high" || r.answer === "too_low")
    )
      byRole.set(r.requisitionId, [...(byRole.get(r.requisitionId) ?? []), r]);
  for (const [role, xs] of byRole) {
    const dims = new Map<string, number>();
    for (const x of xs)
      dims.set(
        x.key.slice(4),
        (dims.get(x.key.slice(4)) ?? 0) + (x.answer === "too_low" ? x.weight : -x.weight),
      );
    const n = xs.reduce((s, x) => s + x.weight, 0);
    const lean = [...dims]
      .map(([dim, net]) => ({
        dim,
        direction: net > 0 ? "up" : "down",
        share: r2(Math.abs(net) / n),
      }))
      .filter((d) => d.share >= 0.2)
      .sort((a, b) => b.share - a.share);
    if (!lean.length) continue;
    const enough = n >= WEIGHT_MIN_ANSWERS;
    out.push({
      kind: "weight_change",
      requisitionId: role,
      dedupeKey: role,
      title: `Reviewers lean towards ${lean.map((l) => `${l.direction === "up" ? "more" : "less"} weight on ${l.dim}`).join(", ")}`,
      // Weights never change from reviews alone: an adverse-impact check must pass first.
      status: "locked",
      detail: {
        lean,
        // With enough answers the server runs the adverse-impact check and
        // opens the proposal only if it passes (fixes.server.ts).
        needsFairness: enough,
        lockedBecause: enough
          ? "Waiting for the adverse-impact check."
          : `Needs ${WEIGHT_MIN_ANSWERS} answers on score parts; has ${Math.round(n)}.`,
      },
      evidence: { answers: Math.round(n) },
    });
  }

  // Parse issues: CV fields reviewers say were misread.
  const fields = new Map<string, number>();
  for (const r of counted)
    if (r.layer === "parse" && r.answer === "wrong")
      fields.set(r.key, (fields.get(r.key) ?? 0) + 1);
  for (const [field, count] of fields)
    if (count >= PARSE_MIN)
      out.push({
        kind: "parse_issue",
        requisitionId: null,
        dedupeKey: field,
        title: `CV reading gets “${field.replace(/_/g, " ")}” wrong (${count} reviews)`,
        status: "open",
        detail: { field },
        evidence: { answers: count },
      });
  return out;
}

function median(xs: number[]): number {
  const v = [...xs].sort((a, b) => a - b);
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m]! : (v[m - 1]! + v[m]!) / 2;
}

function mostCommon(xs: string[]): string | null {
  const m = new Map<string, number>();
  for (const x of xs) m.set(x, (m.get(x) ?? 0) + 1);
  return [...m].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}

const r2 = (v: number) => Math.round(v * 100) / 100;

/* --------------------------------------------------------- reviewer weight */

/** Cohen's kappa over paired categorical answers; null without pairs or with one category. */
export function cohenKappa(pairs: [string, string][]): number | null {
  if (!pairs.length) return null;
  const n = pairs.length;
  const cats = [...new Set(pairs.flat())];
  const po = pairs.filter(([a, b]) => a === b).length / n;
  let pe = 0;
  for (const c of cats) {
    const pa = pairs.filter(([a]) => a === c).length / n;
    const pb = pairs.filter(([, b]) => b === c).length / n;
    pe += pa * pb;
  }
  if (pe >= 1) return po === 1 ? 1 : null;
  return r2((po - pe) / (1 - pe));
}

export const KAPPA_MIN_OVERLAPS = 20;
export const OUTCOME_MIN = 10;

/**
 * A reviewer's weight (plan §8): clamp(kappa, 0.3, 1) once they share 20
 * questions with other reviewers, times a factor from how often hiring later
 * went their way (10+ outcomes); neutral (1) until there is enough to judge.
 */
export function reviewerWeight(o: {
  overlaps: number;
  kappa: number | null;
  outcomes: number;
  outcomeAgreement: number | null;
}): number {
  const k =
    o.overlaps >= KAPPA_MIN_OVERLAPS && o.kappa !== null ? Math.min(1, Math.max(0.3, o.kappa)) : 1;
  const out =
    o.outcomes >= OUTCOME_MIN && o.outcomeAgreement !== null
      ? Math.min(1, Math.max(0.4, 0.4 + 0.6 * o.outcomeAgreement))
      : 1;
  return r2(Math.max(0.3, k * out));
}
