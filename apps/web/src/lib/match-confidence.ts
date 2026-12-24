/**
 * Confidence v1 (docs/match-evaluation-plan.md §6): how sure the system is of a
 * CV read, a score and a ranking, from 0 to 1, each with its reasons. Pure,
 * deterministic and AI-free, so the same inputs always give the same value;
 * shared by the server and the pages. A change to any rule bumps
 * CONFIDENCE_VERSION.
 *
 * Calibration (phase 5) maps these raw values to what reviewers actually
 * agreed with, per organisation, once there are enough answers.
 */

import { textKey, type FormInput, type ReviewItem } from "./match-review";

export const CONFIDENCE_VERSION = "v1.1";

export type Check = { key: string; ok: boolean; score: number; detail: string };
export type LayerConfidence = { value: number; checks: Check[] };

const clamp = (x: number, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, x));
const round = (x: number) => Math.round(x * 1000) / 1000;
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 1);

/* ------------------------------------------------------------------ parsing */

export type ParseInput = {
  text: string;
  email: string | null;
  phone: string | null;
  experienceYears: number | null;
  history: { start?: string | null; end?: string | null; company?: string | null }[];
  skills: string[];
  currentEmployer: string | null;
};

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** A CV date ("February 2020", "02/2020", "2020", "Present") as fractional years, or null. */
export function cvDate(s: string | null | undefined, now = new Date()): number | null {
  if (!s) return null;
  const t = s.trim().toLowerCase();
  if (/^(present|current|now|today|till date|to date|ongoing)$/.test(t))
    return now.getUTCFullYear() + now.getUTCMonth() / 12;
  const year = /(19|20)\d{2}/.exec(t);
  if (!year) return null;
  const y = Number(year[0]);
  const named = MONTHS.findIndex((m) => t.includes(m));
  const numeric = /^(\d{1,2})[/.-](19|20)\d{2}$/.exec(t);
  const month = named >= 0 ? named : numeric ? Number(numeric[1]) - 1 : 0;
  return y + clamp(month, 0, 11) / 12;
}

/** Years covered by dated roles, overlaps merged; null when no role has two dates. */
export function yearsFromHistory(history: ParseInput["history"], now = new Date()): number | null {
  const spans = history
    .map((h) => [cvDate(h.start, now), cvDate(h.end ?? "present", now)] as const)
    .filter((s): s is readonly [number, number] => s[0] !== null && s[1] !== null && s[1] >= s[0])
    .sort((a, b) => a[0] - b[0]);
  if (!spans.length) return null;
  let total = 0;
  let [cs, ce] = spans[0]!;
  for (const [s, e] of spans.slice(1)) {
    if (s <= ce) ce = Math.max(ce, e);
    else {
      total += ce - cs;
      [cs, ce] = [s, e];
    }
  }
  return total + (ce - cs);
}

const norm = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^\p{L}\p{N}+#]+/gu, " ")
    .trim();

/** How sure the CV read is: text quality, cross-checks and grounding (plan §6). */
export function parseConfidence(p: ParseInput, now = new Date()): LayerConfidence {
  const checks: Check[] = [];
  const text = p.text ?? "";
  const chars = text.replace(/\s+/g, "").length;
  checks.push({
    key: "text_length",
    ok: chars >= 800,
    score: chars >= 800 ? 1 : chars >= 300 ? 0.5 : 0,
    detail: `${chars} characters of text read`,
  });
  // eslint-disable-next-line no-control-regex -- counting control characters is the point
  const odd = (text.match(/[\uFFFD\u0000-\u0008\u000E-\u001F]/g) ?? []).length;
  const garbled = chars ? odd / chars : 0;
  checks.push({
    key: "garbled",
    ok: garbled < 0.02,
    score: garbled < 0.02 ? 1 : garbled < 0.08 ? 0.5 : 0,
    detail: `${Math.round(garbled * 1000) / 10}% unreadable characters`,
  });
  const lines = text.split("\n").filter((l) => l.trim().length > 20);
  const split = lines.filter((l) => /\S {4,}\S/.test(l.trim())).length;
  const columns = lines.length ? split / lines.length : 0;
  checks.push({
    key: "two_columns",
    ok: columns < 0.25,
    score: columns < 0.25 ? 1 : 0.6,
    detail:
      columns < 0.25
        ? "single-column layout"
        : "looks like a two-column layout; lines may be read out of order",
  });
  const fromRoles = yearsFromHistory(p.history, now);
  if (fromRoles !== null && p.experienceYears !== null) {
    const gap = Math.abs(fromRoles - p.experienceYears);
    checks.push({
      key: "years",
      ok: gap <= 1.5,
      score: gap <= 1.5 ? 1 : gap <= 4 ? 0.5 : 0,
      detail: `${p.experienceYears} years read; dated roles add up to ${Math.round(fromRoles * 10) / 10}`,
    });
  }
  const impossible = p.history.filter((h) => {
    const s = cvDate(h.start, now);
    const e = cvDate(h.end ?? "present", now);
    return (
      (s !== null && e !== null && s > e + 0.01) || (s !== null && s > cvDate("present", now)!)
    );
  }).length;
  if (p.history.length)
    checks.push({
      key: "dates",
      ok: impossible === 0,
      score: impossible === 0 ? 1 : 0.3,
      detail: impossible
        ? `${impossible} role(s) with impossible dates`
        : "role dates are consistent",
    });
  const emailInText = /[\w.+-]+@[\w-]+\.[\w.-]+/.exec(text)?.[0]?.toLowerCase() ?? null;
  if (emailInText)
    checks.push({
      key: "email",
      ok: Boolean(p.email && p.email.toLowerCase() === emailInText),
      // Soft: people often correct a candidate's e-mail after intake.
      score: p.email && p.email.toLowerCase() === emailInText ? 1 : 0.85,
      detail:
        p.email && p.email.toLowerCase() === emailInText
          ? "e-mail read matches the CV"
          : "the CV's e-mail was not read as written",
    });
  const body = ` ${norm(text)} `;
  const skills = p.skills.filter((s) => s.trim().length > 1).slice(0, 60);
  if (skills.length) {
    const grounded = skills.filter((s) => body.includes(` ${norm(s)} `)).length;
    const share = grounded / skills.length;
    checks.push({
      key: "skills_grounded",
      ok: share >= 0.8,
      score: round(share),
      detail: `${grounded} of ${skills.length} skills read appear in the CV text`,
    });
  }
  const employers = [
    ...new Set(
      [p.currentEmployer, ...p.history.map((h) => h.company)].filter((c): c is string =>
        Boolean(c && c.trim().length > 1),
      ),
    ),
  ].slice(0, 20);
  if (employers.length) {
    const grounded = employers.filter((c) => body.includes(` ${norm(c)} `)).length;
    const share = grounded / employers.length;
    checks.push({
      key: "employers_grounded",
      ok: share >= 0.8,
      score: round(share),
      detail: `${grounded} of ${employers.length} employers read appear in the CV text`,
    });
  }
  return { value: round(mean(checks.map((c) => c.score))), checks };
}

/* ------------------------------------------------------------------ scoring */

export type PoolRequirement = {
  requirement: string;
  kind: "must" | "nice" | "dimension";
  verdict: "met" | "partial" | "missing";
  strength?: "demonstrated" | "listed" | "inferred" | null;
  evidence: unknown[];
};

/** One requirement rating: cited and demonstrated is surest; partial is the least sure. */
export function requirementConfidence(r: PoolRequirement): number {
  const cited = r.evidence.length > 0;
  if (r.verdict === "met")
    return !cited
      ? 0.5
      : r.strength === "demonstrated"
        ? 0.92
        : r.strength === "listed"
          ? 0.75
          : 0.65;
  if (r.verdict === "partial") return cited ? 0.55 : 0.45;
  // "missing": absence is only as sure as the CV read; a cited near-miss is less sure.
  return cited ? 0.6 : 0.72;
}

/** A weighted part score: borderline values (around 50) are the least sure. */
export function partConfidence(score: number): number {
  return round(0.6 + (0.35 * Math.abs(clamp(score, 0, 100) - 50)) / 50);
}

/** "The AI says this is missing" — absence depends on the CV read. */
export const GAP_CONFIDENCE = 0.65;

export type Agreement = { answers: number; agreed: number };
/** Below this many answers the organisation's agreement is not used (plan §6). */
export const AGREEMENT_MIN = 30;

/** Blend a rule-based value with how often reviewers agreed with the AI here. */
export function withAgreement(value: number, a: Agreement | null | undefined): number {
  if (!a || a.answers < AGREEMENT_MIN) return value;
  return round(0.5 * value + 0.5 * (a.agreed / a.answers));
}

/* ---------------------------------------------------------------- retrieval */

/** How sure the system is a CV is on the right side of the cut-offs (60 probable, 75 strong). */
export function retrievalConfidence(o: {
  score: number | null;
  /** Share of must-haves with evidence, 0–1; null when the role has none. */
  mustShare: number | null;
  thresholds?: readonly number[];
}): LayerConfidence {
  const checks: Check[] = [];
  const th = o.thresholds ?? [60, 75];
  if (o.score !== null) {
    const margin = Math.min(...th.map((t) => Math.abs(o.score! - t)));
    const v = round(0.5 + 0.5 * clamp(margin / 15));
    checks.push({
      key: "margin",
      ok: margin >= 7.5,
      score: v,
      detail: `${Math.round(margin)} points from the nearest cut-off`,
    });
  }
  if (o.mustShare !== null)
    checks.push({
      key: "must_haves",
      ok: o.mustShare >= 0.75,
      score: round(0.4 + 0.6 * clamp(o.mustShare)),
      detail: `${Math.round(o.mustShare * 100)}% of must-haves have evidence`,
    });
  return { value: round(mean(checks.map((c) => c.score))), checks };
}

/* ------------------------------------------------------------------ overall */

export type MatchConfidence = {
  version: string;
  /** The weakest layer: a result is only as sure as its least sure part. */
  value: number;
  /** ± band: the fixed prior until reviewers have answered, then a Wilson half-width. */
  band: number;
  parse: number | null;
  retrieval: number | null;
  scoring: number | null;
  /** The two least sure reasons, in plain words. */
  reasons: string[];
  calibrated: boolean;
};

/** Answers needed before the band is measured rather than the fixed prior. */
export const BAND_MIN_ANSWERS = 5;

/** The band: fixed (0.15) until 5 answers, then 1.96·√(p(1−p)/n), between 0.03 and 0.15. */
export function confidenceBand(value: number, answered = 0): number {
  if (answered < BAND_MIN_ANSWERS) return 0.15;
  return round(Math.min(0.15, Math.max(0.03, 1.96 * Math.sqrt((value * (1 - value)) / answered))));
}

export function combine(o: {
  parse: LayerConfidence | null;
  retrieval: LayerConfidence | null;
  scoring: { value: number; reasons: string[] } | null;
  answered?: number;
}): MatchConfidence {
  const layers = [o.parse?.value, o.retrieval?.value, o.scoring?.value].filter(
    (v): v is number => typeof v === "number",
  );
  const value = layers.length ? Math.min(...layers) : 0.5;
  const weak = [
    ...(o.parse?.checks ?? []).map((c) => ({ s: c.score, d: `CV read: ${c.detail}` })),
    ...(o.retrieval?.checks ?? []).map((c) => ({ s: c.score, d: `Ranking: ${c.detail}` })),
    ...(o.scoring?.reasons ?? []).map((d) => ({ s: o.scoring!.value, d: `Score: ${d}` })),
  ]
    .filter((w) => w.s < 0.8)
    .sort((a, b) => a.s - b.s)
    .slice(0, 2)
    .map((w) => w.d);
  return {
    version: CONFIDENCE_VERSION,
    value: round(value),
    band: confidenceBand(value, o.answered ?? 0),
    parse: o.parse?.value ?? null,
    retrieval: o.retrieval?.value ?? null,
    scoring: o.scoring?.value ?? null,
    reasons: weak,
    calibrated: false,
  };
}

/** The scoring layer of a pool ranking: the mean of its requirement ratings. */
export function poolScoring(
  reqs: PoolRequirement[],
  agreement?: Agreement | null,
): { value: number; reasons: string[]; items: Map<string, number> } {
  const items = new Map<string, number>();
  for (const r of reqs)
    items.set(r.requirement, withAgreement(requirementConfidence(r), agreement));
  const unsure = reqs.filter((r) => (items.get(r.requirement) ?? 1) < 0.6);
  return {
    value: round(mean([...items.values()])),
    reasons: unsure.length
      ? [`${unsure.length} requirement rating(s) are borderline or uncited`]
      : [],
    items,
  };
}

/** The scoring layer of a pipeline score: weighted parts plus the AI's missing skills. */
export function pipelineScoring(
  parts: { key: string; score: number; weight: number }[],
  missingSkills: number,
  agreement?: Agreement | null,
): { value: number; reasons: string[]; items: Map<string, number> } {
  const items = new Map<string, number>();
  let wsum = 0;
  let acc = 0;
  for (const p of parts) {
    if (!(p.weight > 0)) continue;
    const c = withAgreement(partConfidence(p.score), agreement);
    items.set(p.key, c);
    acc += c * p.weight;
    wsum += p.weight;
  }
  const partsValue = wsum ? acc / wsum : 1;
  const gaps = missingSkills ? GAP_CONFIDENCE : 1;
  const value = round(missingSkills ? 0.8 * partsValue + 0.2 * gaps : partsValue);
  const borderline = parts.filter((p) => p.weight > 0 && Math.abs(p.score - 50) < 15).length;
  return {
    value,
    reasons: [
      ...(borderline ? [`${borderline} weighted part(s) are borderline`] : []),
      ...(missingSkills ? [`${missingSkills} skill(s) marked missing depend on the CV read`] : []),
    ],
    items,
  };
}

/* ------------------------------------------------------------ form questions */

const PARSE_CHECK_FOR: Record<string, string> = {
  experience_years: "years",
  current_employer: "employers_grounded",
  skills: "skills_grounded",
};

/**
 * Each review question's confidence (plan §5): the sheet asks the least sure
 * first and folds away those at 0.9 or above.
 */
export function withItemConfidence(
  items: ReviewItem[],
  input: FormInput,
  parse: LayerConfidence | null,
  overall: number | null,
): ReviewItem[] {
  const checks = new Map((parse?.checks ?? []).map((c) => [c.key, c.score]));
  const reqs = new Map(
    (input.pool?.requirements ?? []).map((r) => [`req:${textKey(r.requirement)}`, r]),
  );
  const musts = (input.pool?.requirements ?? []).filter((r) => r.kind === "must");
  const retrieval = retrievalConfidence({
    score: overall,
    mustShare: musts.length
      ? musts.filter((r) => r.verdict !== "missing").length / musts.length
      : null,
  }).value;
  const scores = input.pipeline?.scores ?? {};
  const custom = new Map(
    (input.pipeline?.custom ?? []).map((c) => [`dim:custom:${c.key}`, c.score]),
  );
  return items.map((i) => {
    let c: number | null = null;
    if (i.layer === "parse")
      c = checks.get(PARSE_CHECK_FOR[i.key] ?? "") ?? (parse ? parse.value : null);
    else if (i.key === "belongs" || i.key === "rank")
      c = input.subjectKind === "unsurfaced" ? null : retrieval;
    else if (reqs.has(i.key)) c = requirementConfidence(reqs.get(i.key)! as PoolRequirement);
    else if (custom.has(i.key)) c = partConfidence(custom.get(i.key)!);
    else if (i.key.startsWith("dim:")) c = partConfidence(scores[i.key.slice(4)] ?? 0);
    else if (i.key.startsWith("gap:")) c = GAP_CONFIDENCE;
    return { ...i, confidence: c === null ? null : round(c) };
  });
}

/* ------------------------------------------------------- measured agreement */

/** Wilson score interval for k successes out of n (95%); null when n is 0. */
export function wilson(
  k: number,
  n: number,
  z = 1.96,
): { p: number; low: number; high: number } | null {
  if (n <= 0) return null;
  const p = k / n;
  const d = 1 + (z * z) / n;
  const centre = (p + (z * z) / (2 * n)) / d;
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return { p: round(p), low: round(clamp(centre - half)), high: round(clamp(centre + half)) };
}

/** Workbench priority (plan §7.3): unsure results that matter most come first. */
export function evalPriority(confidence: number | null, impact: number): number {
  return round((1 - (confidence ?? 0.5)) * impact);
}

/** Impact of a result on the role's outcome: the top 10 most, near the cut-offs next. */
export function evalImpact(o: { rank: number | null; score: number | null }): number {
  if (o.rank !== null && o.rank <= 10) return 1;
  if (o.score !== null && (Math.abs(o.score - 60) <= 10 || Math.abs(o.score - 75) <= 10))
    return 0.8;
  return 0.5;
}

/** What the probe's score says about a CV never shown: a likely miss is the least sure. */
export function probeConfidence(score: number | null, probable = 60): number {
  if (score === null) return 0.5;
  return score >= probable ? 0.3 : 0.85;
}

/** The workbench stop rule (plan §7.3), or null to keep going. */
export function stopReason(o: {
  layers: { answers: number; low: number | null }[];
  progress: number[];
  remaining: number;
}): string | null {
  const measured = o.layers.filter((l) => l.answers >= 5);
  if (measured.length && measured.every((l) => (l.low ?? 0) >= 0.85))
    return "Every measured layer is at 0.85 or more.";
  const last = o.progress.slice(-5);
  if (last.length === 5 && Math.max(...last) - Math.min(...last) < 0.01)
    return "The last 5 answers moved the estimate by less than 0.01.";
  if (o.remaining === 0) return "Every sampled result has been reviewed.";
  return null;
}

/* --------------------------------------------------- calibration (phase 5) */

export type CalibrationLayer = "parse" | "retrieval" | "scoring";
export type Calibration = { x: number; y: number }[];
/** Counted answers a layer needs before its confidence is calibrated. */
export const CALIBRATION_MIN = 200;

/** Which confidence layer a review answer measures. */
export function calibrationLayer(layer: string): CalibrationLayer | null {
  if (layer === "parse") return "parse";
  if (layer === "retrieval" || layer === "rank") return "retrieval";
  if (layer === "scoring") return "scoring";
  return null;
}

/**
 * Isotonic regression (pool adjacent violators): the non-decreasing step map
 * from shown confidence x to the weighted share of agreement y. Returns the
 * upper x of each step with its y, clamped to [0.02, 0.98].
 */
export function isotonicFit(points: { x: number; y: number; w: number }[]): Calibration {
  const sorted = points.filter((p) => p.w > 0).sort((a, b) => a.x - b.x);
  const blocks: { xMax: number; sum: number; w: number }[] = [];
  for (const p of sorted) {
    blocks.push({ xMax: p.x, sum: p.y * p.w, w: p.w });
    while (blocks.length > 1) {
      const b = blocks[blocks.length - 1]!;
      const a = blocks[blocks.length - 2]!;
      if (a.sum / a.w <= b.sum / b.w) break;
      blocks.splice(blocks.length - 2, 2, { xMax: b.xMax, sum: a.sum + b.sum, w: a.w + b.w });
    }
  }
  // Merge equal x so each step has one upper bound.
  const out: Calibration = [];
  for (const b of blocks) {
    const y = round(clamp(b.sum / b.w, 0.02, 0.98));
    const last = out[out.length - 1];
    if (last && last.x === b.xMax) last.y = y;
    else out.push({ x: round(b.xMax), y });
  }
  return out;
}

/** Apply a calibration map; without one the value is unchanged. */
export function calibrate(map: Calibration | null | undefined, x: number): number {
  if (!map?.length) return x;
  for (const p of map) if (x <= p.x) return p.y;
  return map[map.length - 1]!.y;
}

/** Calibrate each layer of a result, then take the weakest again. */
export function withCalibration(
  c: MatchConfidence,
  maps: Partial<Record<CalibrationLayer, Calibration>>,
): MatchConfidence {
  const used = (Object.keys(maps) as CalibrationLayer[]).filter((k) => maps[k]?.length);
  if (!used.length) return c;
  const layer = (k: CalibrationLayer) => {
    const v = c[k];
    return v === null ? null : round(calibrate(maps[k], v));
  };
  const parse = layer("parse");
  const retrieval = layer("retrieval");
  const scoring = layer("scoring");
  const vals = [parse, retrieval, scoring].filter((v): v is number => v !== null);
  return {
    ...c,
    parse,
    retrieval,
    scoring,
    value: vals.length ? Math.min(...vals) : c.value,
    calibrated: true,
  };
}

/* ------------------------------------------------- outcomes and the trend */

/** A later hiring step that says the result was good (or not); null while open. */
export function outcomeOf(stage: string): boolean | null {
  if (stage === "rejected") return false;
  if (
    ["l2", "l3", "offer", "offer_pending", "offer_released", "offer_accepted", "hired"].includes(
      stage,
    )
  )
    return true;
  return null;
}

export type TrendReview = {
  month: string;
  verdict: "up" | "down" | null;
  shown: boolean;
  outcome: boolean | null;
};
export type TrendAnswer = { month: string; layer: string; agreed: boolean; weight: number };

export type TrendMonth = {
  month: string;
  reviews: number;
  judgedGood: number | null;
  layers: Record<CalibrationLayer, number | null>;
  /** Reviews whose result has an outcome since, and how many the outcome agreed with. */
  outcomes: { linked: number; agreed: number };
};

/** Matching quality by month, oldest first (plan §11, phase 5). */
export function qualityTrend(reviews: TrendReview[], answers: TrendAnswer[]): TrendMonth[] {
  const months = [
    ...new Set([...reviews.map((r) => r.month), ...answers.map((a) => a.month)]),
  ].sort();
  return months.map((month) => {
    const rs = reviews.filter((r) => r.month === month);
    const shown = rs.filter((r) => r.shown && r.verdict);
    const linked = rs.filter((r) => r.shown && r.verdict && r.outcome !== null);
    const layers = {} as Record<CalibrationLayer, number | null>;
    for (const l of ["parse", "retrieval", "scoring"] as const) {
      const xs = answers.filter((a) => a.month === month && calibrationLayer(a.layer) === l);
      const w = xs.reduce((s, a) => s + a.weight, 0);
      layers[l] = w
        ? round(xs.filter((a) => a.agreed).reduce((s, a) => s + a.weight, 0) / w)
        : null;
    }
    return {
      month,
      reviews: rs.length,
      judgedGood: shown.length
        ? round(shown.filter((r) => r.verdict === "up").length / shown.length)
        : null,
      layers,
      outcomes: {
        linked: linked.length,
        agreed: linked.filter((r) => (r.verdict === "up") === r.outcome).length,
      },
    };
  });
}

/** Fields reviewers often find misread here (accepted CV-reading fixes). */
export const WATCHED_PARSE = 0.6;

/** Lower the CV-read confidence where an accepted fix watches a field. */
export function watchParse(p: LayerConfidence | null, fields: string[]): LayerConfidence | null {
  if (!p || !fields.length) return p;
  const checks: Check[] = [
    ...p.checks,
    ...fields.map((f) => ({
      key: `watch:${f}`,
      ok: false,
      score: WATCHED_PARSE,
      detail: `reviewers often find the ${f.replace(/_/g, " ")} misread — check it`,
    })),
  ];
  return { value: round(Math.min(p.value, WATCHED_PARSE)), checks };
}

/** What a role uses, to tell whether a misread CV field can matter for it. */
export type RoleUse = {
  location: string | null;
  workMode: string | null;
  experienceMin: number;
  weights: { experience: number; education: number; career: number };
};

/**
 * Whether a watched CV field matters for this role (plan §9): location only
 * for a role with a place that is not remote, years of experience when the
 * role asks for some or weighs experience, education and current employer
 * when their score parts carry weight; skills always.
 */
export function fieldMatters(field: string, role: RoleUse): boolean {
  switch (field) {
    case "location":
      return Boolean(role.location?.trim()) && role.workMode !== "remote";
    case "experience_years":
      return role.experienceMin > 0 || role.weights.experience > 0;
    case "education":
      return role.weights.education > 0;
    case "current_employer":
      return role.weights.career > 0;
    default:
      return true;
  }
}

/** A reviewer's latest counted answer on one CV field of one candidate. */
export type FieldCheck = { answer: string; corrected: string | null; current: string | null };

/**
 * A reviewer has settled this candidate's field: they said it was read
 * correctly, or their correction is what the record now holds.
 */
export function fieldSettled(c: FieldCheck | undefined): boolean {
  if (!c) return false;
  if (c.answer === "correct") return true;
  const norm = (v: string | null) => (v ?? "").trim().toLowerCase();
  return c.answer === "wrong" && c.corrected !== null && norm(c.corrected) === norm(c.current);
}
