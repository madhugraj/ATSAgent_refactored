/**
 * The matching-ml pass marks (docs/refactor/phase9c-switchover-plan.md §5a) as
 * pure functions over score sets. Everything returned is a count, a rate or a
 * numeric delta: no text, names or per-candidate scores.
 */
export const SCORE_NAMES = [
  "overall",
  "skills",
  "experience",
  "career",
  "impactInnovation",
  "education",
  "social",
] as const;
export type ScoreName = (typeof SCORE_NAMES)[number];
export type ScoreSet = Record<ScoreName, number>;

/** One scored candidate. `py` is null when the service gave no servable answer. */
export type Pair = {
  requisition: string;
  ts: ScoreSet;
  py: ScoreSet | null;
  /** Auto-shortlisted (recommendation "select") with each engine's scores. */
  tsSelect: boolean;
  pySelect: boolean;
};

/** §5a. Do not loosen these to make a run pass. */
export const MARKS = {
  minEqualRate: 0.99,
  maxDelta: 1,
  minSpearman: 0.99,
  minRankedCandidates: 10,
  topN: 10,
  shortlistThreshold: 75,
} as const;

export type Report = {
  cases: number;
  unanswered: number;
  perScore: Record<ScoreName, { equal: number; offByOne: number; offByMore: number; max: number }>;
  rankedRequisitions: number;
  minSpearman: number | null;
  requisitionsBelowSpearman: number;
  shortlistChanges: number;
  top10Changes: number;
  failures: string[];
};

/** 1-based ranks, ties sharing their average rank. */
function ranks(values: number[]): number[] {
  const order = values.map((_, i) => i).sort((a, b) => values[a]! - values[b]!);
  const out = new Array<number>(values.length);
  for (let i = 0; i < order.length;) {
    let j = i;
    while (j + 1 < order.length && values[order[j + 1]!] === values[order[i]!]) j++;
    for (let k = i; k <= j; k++) out[order[k]!] = (i + j) / 2 + 1;
    i = j + 1;
  }
  return out;
}

/** Spearman rank correlation. A side with no spread has none: 1 only if both are identical. */
export function spearman(a: number[], b: number[]): number {
  if (a.every((v, i) => v === b[i])) return 1;
  const [x, y] = [ranks(a), ranks(b)];
  const mean = (a.length + 1) / 2;
  let [xy, xx, yy] = [0, 0, 0];
  for (let i = 0; i < x.length; i++) {
    const [dx, dy] = [x[i]! - mean, y[i]! - mean];
    xy += dx * dy;
    xx += dx * dx;
    yy += dy * dy;
  }
  return xx && yy ? xy / Math.sqrt(xx * yy) : 0;
}

/** Positions of the top N by score; equal scores keep their input order on both sides. */
const top = (scores: number[]) =>
  scores
    .map((s, i) => [s, i] as const)
    .sort((a, b) => b[0] - a[0] || a[1] - b[1])
    .slice(0, MARKS.topN)
    .map(([, i]) => i)
    .join();

export function evaluate(pairs: Pair[]): Report {
  const answered = pairs.filter((p): p is Pair & { py: ScoreSet } => p.py !== null);
  const failures: string[] = [];
  if (!pairs.length) failures.push("no cases were compared");
  const unanswered = pairs.length - answered.length;
  if (unanswered) failures.push(`${unanswered} cases got no servable answer from the service`);

  const perScore = {} as Report["perScore"];
  for (const name of SCORE_NAMES) {
    const s = { equal: 0, offByOne: 0, offByMore: 0, max: 0 };
    for (const p of answered) {
      const delta = Math.abs(p.py[name] - p.ts[name]);
      if (delta === 0) s.equal++;
      else if (delta <= MARKS.maxDelta) s.offByOne++;
      else s.offByMore++; // NaN lands here too
      s.max = Math.max(s.max, delta);
    }
    perScore[name] = s;
    if (answered.length && s.equal / answered.length < MARKS.minEqualRate)
      failures.push(`${name}: equal in fewer than ${MARKS.minEqualRate * 100}% of cases`);
    if (s.offByMore)
      failures.push(`${name}: ${s.offByMore} cases more than ${MARKS.maxDelta} point apart`);
  }

  const groups = new Map<string, typeof answered>();
  for (const p of answered) groups.set(p.requisition, [...(groups.get(p.requisition) ?? []), p]);
  let [rankedRequisitions, requisitionsBelowSpearman, top10Changes] = [0, 0, 0];
  let minSpearman: number | null = null;
  for (const group of groups.values()) {
    const ts = group.map((p) => p.ts.overall);
    const py = group.map((p) => p.py.overall);
    if (top(ts) !== top(py)) top10Changes++;
    if (group.length < MARKS.minRankedCandidates) continue;
    rankedRequisitions++;
    const rho = spearman(ts, py);
    minSpearman = Math.min(minSpearman ?? 1, rho);
    if (rho < MARKS.minSpearman) requisitionsBelowSpearman++;
  }
  if (requisitionsBelowSpearman)
    failures.push(
      `Spearman below ${MARKS.minSpearman} in ${requisitionsBelowSpearman} requisitions`,
    );
  if (top10Changes) failures.push(`top ${MARKS.topN} changed in ${top10Changes} requisitions`);

  const over = (s: ScoreSet) => s.overall >= MARKS.shortlistThreshold;
  const shortlistChanges = answered.filter(
    (p) => over(p.ts) !== over(p.py) || p.tsSelect !== p.pySelect,
  ).length;
  if (shortlistChanges) failures.push(`${shortlistChanges} candidates changed shortlist side`);

  return {
    cases: pairs.length,
    unanswered,
    perScore,
    rankedRequisitions,
    minSpearman,
    requisitionsBelowSpearman,
    shortlistChanges,
    top10Changes,
    failures,
  };
}
