/**
 * Adverse-impact check for weight changes the reviews suggest
 * (docs/match-evaluation-plan.md §9), pure.
 *
 * The product does not collect protected attributes (as src/lib/bias.server.ts
 * says), so the check uses groups it can observe: intake source, CV language
 * (a proxy for national origin), country, and experience band (a proxy for
 * age). The role's scored candidates are re-ranked deterministically under the
 * current and the proposed weights — no AI — and the proposal passes only if
 * no group falls below four-fifths of the best group's selection rate where
 * it did not before, and no group's selection rate drops by more than a fifth.
 */

export const BUILTIN_DIMS = [
  "skills",
  "experience",
  "career",
  "impact",
  "education",
  "social",
] as const;
export type BuiltinDim = (typeof BUILTIN_DIMS)[number];
export type Weights = Record<BuiltinDim, number>;

export type FairnessCandidate = {
  id: string;
  parts: Record<string, number>;
  groups: Record<GroupKind, string | null>;
};
export type GroupKind = "source" | "language" | "country" | "experience";
export const GROUP_LABEL: Record<GroupKind, string> = {
  source: "intake source",
  language: "CV language",
  country: "country",
  experience: "experience band",
};

export const FAIRNESS = {
  /** Candidates the check needs to say anything. */
  minCandidates: 20,
  /** A group needs this many people to be compared. */
  minGroup: 5,
  parity: 0.8,
  maxDrop: 0.2,
  topN: 25,
  /** Points moved per dimension reviewers lean on. */
  step: 5,
} as const;

/** The proposed weights: ±step on each leaning dimension, the rest rebalanced to the total. */
export function proposeWeights(
  current: Weights,
  lean: { dim: string; direction: string }[],
  step: number = FAIRNESS.step,
  /** What the built-in weights must total: 100 less the custom dimensions. */
  total = 100,
): Weights | null {
  const moves = lean.filter((l): l is { dim: BuiltinDim; direction: string } =>
    (BUILTIN_DIMS as readonly string[]).includes(l.dim),
  );
  if (!moves.length) return null;
  const next = { ...current };
  for (const m of moves)
    next[m.dim] = Math.max(0, next[m.dim] + (m.direction === "up" ? step : -step));
  // Rebalance the dimensions nobody leaned on, in proportion, to total 100.
  const fixed = new Set(moves.map((m) => m.dim));
  const free = BUILTIN_DIMS.filter((d) => !fixed.has(d) && next[d] > 0);
  let diff = total - BUILTIN_DIMS.reduce((s, d) => s + next[d], 0);
  const pool = free.reduce((s, d) => s + next[d], 0);
  if (diff !== 0 && pool > 0) {
    for (const d of free) next[d] = Math.max(0, Math.round(next[d] + (diff * next[d]) / pool));
    diff = total - BUILTIN_DIMS.reduce((s, d) => s + next[d], 0);
    // Put any rounding remainder on the largest free dimension.
    const big = [...free].sort((a, b) => next[b] - next[a])[0];
    if (big) next[big] = Math.max(0, next[big] + diff);
  }
  if (BUILTIN_DIMS.reduce((s, d) => s + next[d], 0) !== total) return null;
  if (BUILTIN_DIMS.every((d) => next[d] === current[d])) return null;
  return next;
}

const scoreOf = (c: FairnessCandidate, w: Weights) =>
  BUILTIN_DIMS.reduce((s, d) => s + (c.parts[d] ?? 0) * w[d], 0) / 100;

function selected(cands: FairnessCandidate[], w: Weights, n: number): Set<string> {
  return new Set(
    [...cands]
      .sort((a, b) => scoreOf(b, w) - scoreOf(a, w) || a.id.localeCompare(b.id))
      .slice(0, n)
      .map((c) => c.id),
  );
}

export type GroupRate = {
  kind: GroupKind;
  group: string;
  size: number;
  before: number;
  after: number;
  parityBefore: number;
  parityAfter: number;
};

export type FairnessResult = {
  checked: boolean;
  passed: boolean;
  /** Plain-words reasons when it did not pass (or could not check). */
  problems: string[];
  candidates: number;
  topN: number;
  /** How many of the top N change. */
  moved: number;
  groups: GroupRate[];
};

/** Re-rank under both weights and compare selection rates per observable group. */
export function fairnessCheck(
  cands: FairnessCandidate[],
  current: Weights,
  proposed: Weights,
): FairnessResult {
  const n = Math.min(FAIRNESS.topN, Math.floor(cands.length / 2));
  if (cands.length < FAIRNESS.minCandidates)
    return {
      checked: false,
      passed: false,
      problems: [
        `Only ${cands.length} scored candidates on this role; the check needs ${FAIRNESS.minCandidates}.`,
      ],
      candidates: cands.length,
      topN: n,
      moved: 0,
      groups: [],
    };
  const before = selected(cands, current, n);
  const after = selected(cands, proposed, n);
  const groups: GroupRate[] = [];
  const problems: string[] = [];
  for (const kind of Object.keys(GROUP_LABEL) as GroupKind[]) {
    const by = new Map<string, FairnessCandidate[]>();
    for (const c of cands) {
      const g = c.groups[kind];
      if (g) by.set(g, [...(by.get(g) ?? []), c]);
    }
    const rows = [...by]
      .filter(([, xs]) => xs.length >= FAIRNESS.minGroup)
      .map(([group, xs]) => ({
        group,
        size: xs.length,
        before: xs.filter((c) => before.has(c.id)).length / xs.length,
        after: xs.filter((c) => after.has(c.id)).length / xs.length,
      }));
    if (rows.length < 2) continue;
    const bestBefore = Math.max(...rows.map((r) => r.before));
    const bestAfter = Math.max(...rows.map((r) => r.after));
    for (const r of rows) {
      const pb = bestBefore > 0 ? r.before / bestBefore : 1;
      const pa = bestAfter > 0 ? r.after / bestAfter : 1;
      groups.push({
        kind,
        group: r.group,
        size: r.size,
        before: r2(r.before),
        after: r2(r.after),
        parityBefore: r2(pb),
        parityAfter: r2(pa),
      });
      const label = `${GROUP_LABEL[kind]} “${r.group}”`;
      if (pa < FAIRNESS.parity && pb >= FAIRNESS.parity)
        problems.push(
          `${label} would be selected at ${Math.round(pa * 100)}% of the best group's rate (under four-fifths).`,
        );
      if (r.before > 0 && (r.before - r.after) / r.before > FAIRNESS.maxDrop)
        problems.push(
          `${label} would fall from ${Math.round(r.before * 100)}% to ${Math.round(r.after * 100)}% selected.`,
        );
    }
  }
  return {
    checked: true,
    passed: problems.length === 0,
    problems,
    candidates: cands.length,
    topN: n,
    moved: [...after].filter((id) => !before.has(id)).length,
    groups,
  };
}

/** The experience band a candidate falls in (an age proxy, compared not stored). */
export function experienceBand(years: number | null): string | null {
  if (years === null || !Number.isFinite(years)) return null;
  if (years < 3) return "0–2 yrs";
  if (years < 8) return "3–7 yrs";
  if (years < 15) return "8–14 yrs";
  return "15+ yrs";
}

const r2 = (v: number) => Math.round(v * 100) / 100;
