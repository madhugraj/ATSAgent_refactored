/**
 * Match evaluation workbench (docs/match-evaluation-plan.md §7.3, phase 3).
 *
 * A run samples one role's results by stratum — the top 10, near the 60/75
 * cut-offs, low confidence, a 5% spot check of high-confidence results, and
 * CVs the ranking never showed (optionally probed by the same AI review,
 * metered as `match_eval_probe` and capped by the owner's probe budget) — and
 * orders them by priority, (1 − confidence) × impact. Recruiters review them
 * with the same fixed answers; each answer updates the role's measured
 * agreement, and the stop rule says when the role is measured well enough.
 *
 * Reviews judge the AI only and never move a candidate. Every query carries
 * the organisation.
 */
import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";

import {
  applications,
  matchEvalItems,
  matchEvalRuns,
  matchReviewAnswers,
  matchReviews,
  matchScores,
  profileMatchScores,
  trainingSettings,
  type EvalStratum,
} from "@db/schema";
import {
  evalImpact,
  evalPriority,
  probeConfidence,
  stopReason,
  wilson,
} from "@/lib/match-confidence";
import { isDispute, type ReviewLayer, type ReviewSubject } from "@/lib/match-review";
import { db } from "../db";
import { log } from "../log";

export const SAMPLE = { top: 10, cutoff: 10, lowConfidence: 10, neverShown: 10, spotShare: 0.05 };
export const LOW_CONFIDENCE = 0.65;
export const HIGH_CONFIDENCE = 0.85;
export const DEFAULT_PROBE_BUDGET = 20;

type Actor = { orgId: string; userId: string };

type Pick = {
  candidateId: string;
  subjectKind: ReviewSubject;
  stratum: EvalStratum;
  confidence: number | null;
  impact: number;
  probeScore?: number | null;
};

/** Stable overlap pick: about 1 in 5 items is also shown to a second reviewer. */
export function isOverlap(candidateId: string): boolean {
  let h = 0;
  for (const ch of candidateId) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h % 5 === 0;
}

export async function probeBudgetOf(orgId: string): Promise<number> {
  const [row] = await db
    .select({ budget: trainingSettings.probeBudget })
    .from(trainingSettings)
    .where(eq(trainingSettings.orgId, orgId))
    .limit(1);
  return row?.budget ?? DEFAULT_PROBE_BUDGET;
}

/** The role's results as shown, with their scores, ranks and confidence. */
async function roleResults(orgId: string, requisitionId: string) {
  const pool = await db
    .select({
      candidateId: profileMatchScores.candidateId,
      overall: profileMatchScores.overallScore,
      coarseRank: profileMatchScores.coarseRank,
      stage: profileMatchScores.reviewStage,
    })
    .from(profileMatchScores)
    .where(
      and(eq(profileMatchScores.orgId, orgId), eq(profileMatchScores.requisitionId, requisitionId)),
    );
  const scored = await db
    .selectDistinctOn([applications.candidateId], {
      candidateId: applications.candidateId,
      overall: matchScores.overallScore,
    })
    .from(matchScores)
    .innerJoin(
      applications,
      and(eq(applications.id, matchScores.applicationId), eq(applications.orgId, orgId)),
    )
    .where(and(eq(matchScores.orgId, orgId), eq(applications.requisitionId, requisitionId)))
    .orderBy(applications.candidateId, desc(matchScores.computedAt));
  const pipe = new Map(scored.map((s) => [s.candidateId, s.overall]));
  const shown = new Map<string, { score: number; kind: ReviewSubject }>();
  for (const [id, overall] of pipe) shown.set(id, { score: overall, kind: "pipeline_score" });
  for (const p of pool)
    if (!shown.has(p.candidateId) && p.stage === "judged" && p.overall !== null)
      shown.set(p.candidateId, { score: p.overall, kind: "pool_rank" });
  const ranked = [...shown.entries()]
    .map(([candidateId, s]) => ({ candidateId, ...s }))
    .sort((a, b) => b.score - a.score)
    .map((r, i) => ({ ...r, rank: i + 1 }));
  const neverShown = pool
    .filter((p) => !shown.has(p.candidateId))
    .sort((a, b) => (a.coarseRank ?? 1e9) - (b.coarseRank ?? 1e9));
  return { ranked, neverShown };
}

/** Pure: pick the sample from the role's results (plan §7.3). */
export function pickSample(
  ranked: { candidateId: string; score: number; kind: ReviewSubject; rank: number }[],
  confidence: Map<string, number>,
  neverShown: { candidateId: string }[],
  neverShownCount: number,
  random: () => number = Math.random,
): Pick[] {
  const picked = new Map<string, Pick>();
  const add = (r: (typeof ranked)[number], stratum: EvalStratum) => {
    if (picked.has(r.candidateId)) return;
    const c = confidence.get(r.candidateId) ?? null;
    picked.set(r.candidateId, {
      candidateId: r.candidateId,
      subjectKind: r.kind,
      stratum,
      confidence: c,
      impact: evalImpact({ rank: r.rank, score: r.score }),
    });
  };
  for (const r of ranked.slice(0, SAMPLE.top)) add(r, "top");
  ranked
    .filter((r) => !picked.has(r.candidateId))
    .map((r) => ({ r, d: Math.min(Math.abs(r.score - 60), Math.abs(r.score - 75)) }))
    .filter((x) => x.d <= 10)
    .sort((a, b) => a.d - b.d)
    .slice(0, SAMPLE.cutoff)
    .forEach((x) => add(x.r, "cutoff"));
  ranked
    .filter(
      (r) => !picked.has(r.candidateId) && (confidence.get(r.candidateId) ?? 1) < LOW_CONFIDENCE,
    )
    .sort((a, b) => (confidence.get(a.candidateId) ?? 1) - (confidence.get(b.candidateId) ?? 1))
    .slice(0, SAMPLE.lowConfidence)
    .forEach((r) => add(r, "low_confidence"));
  const sure = ranked.filter(
    (r) => !picked.has(r.candidateId) && (confidence.get(r.candidateId) ?? 0) >= HIGH_CONFIDENCE,
  );
  const spot = sure.length ? Math.max(1, Math.ceil(sure.length * SAMPLE.spotShare)) : 0;
  [...sure]
    .sort(() => random() - 0.5)
    .slice(0, spot)
    .forEach((r) => add(r, "spot_check"));
  // CVs never shown: the next ones down the evidence ranking, then a random few.
  const head = neverShown.slice(0, Math.ceil(neverShownCount / 2));
  const rest = neverShown.slice(head.length).sort(() => random() - 0.5);
  for (const n of [...head, ...rest].slice(0, neverShownCount))
    picked.set(n.candidateId, {
      candidateId: n.candidateId,
      subjectKind: "unsurfaced",
      stratum: "never_shown",
      confidence: null,
      impact: 0.8,
    });
  return [...picked.values()];
}

/** Start an evaluation run for a role (or return the one already open). */
export async function startRun(
  ctx: Actor,
  requisitionId: string,
  opts: { probe: boolean },
): Promise<{ runId: string; existing: boolean }> {
  const [open] = await db
    .select({ id: matchEvalRuns.id })
    .from(matchEvalRuns)
    .where(
      and(
        eq(matchEvalRuns.orgId, ctx.orgId),
        eq(matchEvalRuns.requisitionId, requisitionId),
        eq(matchEvalRuns.status, "open"),
      ),
    )
    .limit(1);
  if (open) return { runId: open.id, existing: true };

  const { ranked, neverShown } = await roleResults(ctx.orgId, requisitionId);
  if (!ranked.length && !neverShown.length)
    throw new Error("This role has no matching results to evaluate yet.");
  const { matchConfidence } = await import("./confidence.server");
  const conf = await matchConfidence(
    ctx.orgId,
    requisitionId,
    ranked.slice(0, 120).map((r) => r.candidateId),
  );
  const confidence = new Map<string, number>();
  for (const r of ranked) {
    const c = conf.get(r.candidateId);
    const v = r.kind === "pipeline_score" ? c?.pipeline?.value : c?.pool?.value;
    if (typeof v === "number") confidence.set(r.candidateId, v);
  }
  const budget = opts.probe ? await probeBudgetOf(ctx.orgId) : 0;
  const neverShownCount = Math.min(neverShown.length, Math.max(SAMPLE.neverShown, budget));
  const sample = pickSample(ranked, confidence, neverShown, neverShownCount);

  // The probe: the ranking's own AI review on the CVs never shown.
  let probe: { budget: number; judged: number; likelyMissed: number; skipped: string | null } = {
    budget,
    judged: 0,
    likelyMissed: 0,
    skipped: opts.probe ? null : "Not requested: the missed-CV estimate rests on reviewers only.",
  };
  if (opts.probe && budget === 0)
    probe.skipped = "The organisation's probe budget is 0, so the probe is off.";
  const toProbe = sample.filter((s) => s.stratum === "never_shown").slice(0, budget);
  if (opts.probe && budget > 0 && toProbe.length) {
    const { spendCapRefusal } = await import("../ai-spend-cap");
    const refusal = await spendCapRefusal(ctx.orgId);
    if (refusal) probe.skipped = refusal;
    else {
      const { probeCandidates, PROBABLE_FIT } = await import("../candidates/profile-match.server");
      try {
        const results = await probeCandidates(
          ctx.orgId,
          requisitionId,
          toProbe.map((s) => s.candidateId),
        );
        const by = new Map(results.map((r) => [r.candidateId, r.overall]));
        for (const s of sample)
          if (by.has(s.candidateId)) {
            s.probeScore = by.get(s.candidateId) ?? null;
            s.confidence = probeConfidence(s.probeScore ?? null, PROBABLE_FIT);
          }
        probe = {
          budget,
          judged: results.filter((r) => r.overall !== null).length,
          likelyMissed: results.filter((r) => (r.overall ?? 0) >= PROBABLE_FIT).length,
          skipped: null,
        };
      } catch (e) {
        log.warn("match_eval.probe_failed", { org_id: ctx.orgId, error: e as Error });
        probe.skipped = "The probe could not run; the missed-CV estimate rests on reviewers only.";
      }
    }
  }

  const before = await measureRole(ctx.orgId, requisitionId, null);
  const [run] = await db
    .insert(matchEvalRuns)
    .values({
      orgId: ctx.orgId,
      requisitionId,
      createdBy: ctx.userId,
      confidenceBefore: {
        ...before,
        neverShownTotal: neverShown.length,
        system: meanConfidence(sample),
      },
      probe,
    })
    .returning({ id: matchEvalRuns.id });
  if (sample.length)
    await db.insert(matchEvalItems).values(
      sample.map((s) => ({
        orgId: ctx.orgId,
        runId: run!.id,
        candidateId: s.candidateId,
        subjectKind: s.subjectKind,
        stratum: s.stratum,
        confidence: s.confidence === null ? null : s.confidence.toFixed(3),
        impact: s.impact.toFixed(2),
        probeScore: s.probeScore ?? null,
        overlap: isOverlap(s.candidateId),
      })),
    );
  return { runId: run!.id, existing: false };
}

const meanConfidence = (items: { confidence: number | null }[]) => {
  const v = items.map((i) => i.confidence).filter((c): c is number => c !== null);
  return v.length ? Math.round((v.reduce((a, b) => a + b, 0) / v.length) * 1000) / 1000 : null;
};

export async function loadRun(orgId: string, runId: string) {
  const [run] = await db
    .select()
    .from(matchEvalRuns)
    .where(and(eq(matchEvalRuns.id, runId), eq(matchEvalRuns.orgId, orgId)))
    .limit(1);
  if (!run) throw new Error("That evaluation run does not exist.");
  return run;
}

/** Check a review given in a run: the run is open and samples this result. */
export async function assertRunItem(
  orgId: string,
  runId: string,
  ref: { requisitionId: string; candidateId: string; subjectKind: ReviewSubject },
): Promise<EvalStratum> {
  const run = await loadRun(orgId, runId);
  if (run.status !== "open") throw new Error("This evaluation run is finished.");
  if (run.requisitionId !== ref.requisitionId) throw new Error("That result is not in this run.");
  const [item] = await db
    .select({ stratum: matchEvalItems.stratum })
    .from(matchEvalItems)
    .where(
      and(
        eq(matchEvalItems.orgId, orgId),
        eq(matchEvalItems.runId, runId),
        eq(matchEvalItems.candidateId, ref.candidateId),
        eq(matchEvalItems.subjectKind, ref.subjectKind),
      ),
    )
    .limit(1);
  if (!item) throw new Error("That result is not in this run.");
  return item.stratum;
}

export type RoleMeasure = {
  reviews: number;
  verdict: {
    answers: number;
    agreed: number;
    p: number | null;
    low: number | null;
    high: number | null;
  };
  layers: Record<
    ReviewLayer,
    { answers: number; agreed: number; p: number | null; low: number | null; high: number | null }
  >;
  /** Among CVs never shown that reviewers checked: how many should have been shown. */
  missed: {
    checked: number;
    belong: number;
    p: number | null;
    low: number | null;
    high: number | null;
  };
  overlap: { pairs: number; agreed: number };
};

/**
 * Measured agreement with the AI for a role: by verdict and by layer (weighted
 * answers), the share of CVs never shown that belonged, and how often two
 * reviewers agreed. With a run, only that run's reviews count.
 */
export async function measureRole(
  orgId: string,
  requisitionId: string,
  runId: string | null,
): Promise<RoleMeasure> {
  const reviews = await db
    .select({
      id: matchReviews.id,
      verdict: matchReviews.verdict,
      candidateId: matchReviews.candidateId,
      subjectKind: matchReviews.subjectKind,
      reviewer: matchReviews.reviewerUserId,
    })
    .from(matchReviews)
    .where(
      and(
        eq(matchReviews.orgId, orgId),
        eq(matchReviews.requisitionId, requisitionId),
        isNull(matchReviews.staleAt),
        runId ? eq(matchReviews.evalRunId, runId) : undefined,
      ),
    )
    .limit(5000);
  const ids = reviews.map((r) => r.id);
  const answers = ids.length
    ? await db
        .select({
          reviewId: matchReviewAnswers.reviewId,
          layer: matchReviewAnswers.layer,
          key: matchReviewAnswers.itemKey,
          answer: matchReviewAnswers.answer,
          ai: matchReviewAnswers.aiValue,
          weight: matchReviewAnswers.weight,
        })
        .from(matchReviewAnswers)
        .where(and(eq(matchReviewAnswers.orgId, orgId), inArray(matchReviewAnswers.reviewId, ids)))
    : [];
  const { reviewerWeightsOf } = await import("./reviewers.server");
  const rw = await reviewerWeightsOf(orgId);
  const reviewerOf = new Map(reviews.map((r) => [r.id, r.reviewer]));
  // An answer counts as much as its reviewer's agreement record allows.
  const weightOf = (a: { reviewId: string; weight: string }) => {
    const who = reviewerOf.get(a.reviewId);
    return Number(a.weight) * (who ? (rw.get(who) ?? 1) : 1);
  };
  const layers = {} as RoleMeasure["layers"];
  for (const layer of ["parse", "retrieval", "scoring", "rank"] as const) {
    const rows = answers.filter((a) => a.layer === layer && Number(a.weight) > 0);
    const w = rows.reduce((s, a) => s + weightOf(a), 0);
    const agreed = rows
      .filter(
        (a) =>
          !isDispute(layer, a.key, a.answer, (a.ai as { value?: string } | null)?.value ?? null),
      )
      .reduce((s, a) => s + weightOf(a), 0);
    const n = Math.round(w);
    const k = Math.round(agreed);
    const ci = wilson(k, n);
    layers[layer] = {
      answers: rows.length,
      agreed: k,
      p: ci?.p ?? null,
      low: ci?.low ?? null,
      high: ci?.high ?? null,
    };
  }
  const shown = reviews.filter((r) => r.subjectKind !== "unsurfaced" && r.verdict);
  const up = shown.filter((r) => r.verdict === "up").length;
  const vci = wilson(up, shown.length);
  const missedRows = reviews.filter((r) => r.subjectKind === "unsurfaced");
  const belongIds = new Set(
    answers.filter((a) => a.key === "belongs" && a.answer === "yes").map((a) => a.reviewId),
  );
  const belong = missedRows.filter((r) => belongIds.has(r.id)).length;
  const mci = wilson(belong, missedRows.length);
  // Two reviewers on the same result: did their verdicts agree?
  const bySubject = new Map<string, ("up" | "down")[]>();
  for (const r of reviews) {
    if (!r.verdict) continue;
    const k = `${r.candidateId}|${r.subjectKind}`;
    bySubject.set(k, [...(bySubject.get(k) ?? []), r.verdict as "up" | "down"]);
  }
  let pairs = 0;
  let agreed = 0;
  for (const v of bySubject.values())
    if (v.length >= 2) {
      pairs++;
      if (v.every((x) => x === v[0])) agreed++;
    }
  return {
    reviews: reviews.length,
    verdict: {
      answers: shown.length,
      agreed: up,
      p: vci?.p ?? null,
      low: vci?.low ?? null,
      high: vci?.high ?? null,
    },
    layers,
    missed: {
      checked: missedRows.length,
      belong,
      p: mci?.p ?? null,
      low: mci?.low ?? null,
      high: mci?.high ?? null,
    },
    overlap: { pairs, agreed },
  };
}

/** The headline the stop rule follows: the verdict agreement estimate. */
const headline = (m: RoleMeasure) => m.verdict.p ?? 0;

/** After an answer in a run: record the estimate for the stop rule. Never fails the answer. */
export async function afterRunAnswer(orgId: string, runId: string): Promise<void> {
  try {
    const run = await loadRun(orgId, runId);
    const m = await measureRole(orgId, run.requisitionId, runId);
    const progress = [
      ...(run.progress ?? []),
      { at: new Date().toISOString(), answers: m.reviews, value: headline(m) },
    ].slice(-200);
    await db
      .update(matchEvalRuns)
      .set({ progress })
      .where(and(eq(matchEvalRuns.id, runId), eq(matchEvalRuns.orgId, orgId)));
  } catch (e) {
    log.warn("match_eval.progress_failed", { org_id: orgId, error: e as Error });
  }
}

/** The reviewer's queue: unreviewed results by priority; another's only when overlapped. */
export async function runQueue(ctx: Actor, runId: string) {
  const run = await loadRun(ctx.orgId, runId);
  const items = await db
    .select({
      candidateId: matchEvalItems.candidateId,
      subjectKind: matchEvalItems.subjectKind,
      stratum: matchEvalItems.stratum,
      confidence: matchEvalItems.confidence,
      impact: matchEvalItems.impact,
      probeScore: matchEvalItems.probeScore,
      overlap: matchEvalItems.overlap,
    })
    .from(matchEvalItems)
    .where(and(eq(matchEvalItems.orgId, ctx.orgId), eq(matchEvalItems.runId, runId)))
    .orderBy(asc(matchEvalItems.createdAt));
  const done = await db
    .select({
      candidateId: matchReviews.candidateId,
      subjectKind: matchReviews.subjectKind,
      reviewer: matchReviews.reviewerUserId,
      verdict: matchReviews.verdict,
    })
    .from(matchReviews)
    .where(and(eq(matchReviews.orgId, ctx.orgId), eq(matchReviews.evalRunId, runId)));
  const key = (c: string, k: string) => `${c}|${k}`;
  const mine = new Map(
    done
      .filter((d) => d.reviewer === ctx.userId)
      .map((d) => [key(d.candidateId, d.subjectKind), d.verdict]),
  );
  const others = new Set(
    done.filter((d) => d.reviewer !== ctx.userId).map((d) => key(d.candidateId, d.subjectKind)),
  );
  const names = await candidateLabels(
    ctx.orgId,
    items.map((i) => i.candidateId),
  );
  const rows = items.map((i) => {
    const k = key(i.candidateId, i.subjectKind);
    const confidence = i.confidence === null ? null : Number(i.confidence);
    return {
      candidateId: i.candidateId,
      subjectKind: i.subjectKind,
      stratum: i.stratum,
      label: names.get(i.candidateId) ?? "Candidate",
      confidence,
      probeScore: i.probeScore,
      priority: evalPriority(confidence, Number(i.impact)),
      reviewedByMe: mine.has(k),
      myVerdict: mine.get(k) ?? null,
      // Another reviewer has it: shown again only when it is an overlap item.
      takenByOther: others.has(k) && !i.overlap,
      overlap: i.overlap,
    };
  });
  const todo = rows
    .filter((r) => !r.reviewedByMe && !r.takenByOther)
    .sort((a, b) => b.priority - a.priority);
  const m = await measureRole(ctx.orgId, run.requisitionId, runId);
  const stop = stopReason({
    layers: Object.values(m.layers).map((l) => ({ answers: l.answers, low: l.low })),
    progress: (run.progress ?? []).map((p) => p.value),
    remaining: todo.length,
  });
  return {
    run: {
      id: run.id,
      requisitionId: run.requisitionId,
      status: run.status,
      probe: run.probe,
      createdAt: run.createdAt.toISOString(),
    },
    todo,
    done: rows.filter((r) => r.reviewedByMe),
    measure: m,
    stop,
  };
}

async function candidateLabels(orgId: string, ids: string[]) {
  if (!ids.length) return new Map<string, string>();
  const { candidates } = await import("@db/schema");
  const rows = await db
    .select({ id: candidates.id, name: candidates.fullName })
    .from(candidates)
    .where(and(eq(candidates.orgId, orgId), inArray(candidates.id, ids)));
  return new Map(rows.map((r) => [r.id, r.name]));
}

/** Finish a run: freeze the after-measure and why it stopped. */
export async function completeRun(ctx: Actor, runId: string) {
  const run = await loadRun(ctx.orgId, runId);
  if (run.status === "done") return { ok: true };
  const q = await runQueue(ctx, runId);
  await db
    .update(matchEvalRuns)
    .set({
      status: "done",
      completedAt: new Date(),
      confidenceAfter: { ...q.measure },
      stopReason: q.stop ?? "Finished by a reviewer before the stop rule.",
    })
    .where(and(eq(matchEvalRuns.id, runId), eq(matchEvalRuns.orgId, ctx.orgId)));
  return { ok: true };
}

/** The run report: before and after, strata, causes, the missed-CV estimate, trust checks. */
export async function runReport(orgId: string, runId: string) {
  const run = await loadRun(orgId, runId);
  const after =
    run.status === "done" && run.confidenceAfter
      ? (run.confidenceAfter as unknown as RoleMeasure)
      : await measureRole(orgId, run.requisitionId, runId);
  const before = run.confidenceBefore as unknown as RoleMeasure & {
    neverShownTotal: number;
    system: number | null;
  };
  const strata = await db
    .select({ stratum: matchEvalItems.stratum, n: sql<number>`count(*)::int` })
    .from(matchEvalItems)
    .where(and(eq(matchEvalItems.orgId, orgId), eq(matchEvalItems.runId, runId)))
    .groupBy(matchEvalItems.stratum);
  const { roleQuality } = await import("./quality.server");
  const causes = await roleQuality(orgId, run.requisitionId, runId);
  const total = before?.neverShownTotal ?? 0;
  const est = after.missed;
  return {
    run: {
      id: run.id,
      requisitionId: run.requisitionId,
      status: run.status,
      stopReason: run.stopReason,
      createdAt: run.createdAt.toISOString(),
      completedAt: run.completedAt?.toISOString() ?? null,
      probe: run.probe,
    },
    before: { verdict: before?.verdict ?? null, system: before?.system ?? null },
    after,
    strata: Object.fromEntries(strata.map((s) => [s.stratum, s.n])),
    missedEstimate:
      est.checked && est.low !== null && est.high !== null
        ? {
            neverShown: total,
            low: Math.round(est.low * total),
            high: Math.round(est.high * total),
            checked: est.checked,
          }
        : null,
    causes: {
      whereWrong: causes.whereWrong,
      topDisputed: causes.topDisputed.slice(0, 5),
      missedReasons: causes.missed.reasons,
    },
    trust: {
      notCounted: causes.notCounted,
      rushed: causes.rushed,
      overlapPairs: after.overlap.pairs,
      overlapAgreed: after.overlap.agreed,
    },
  };
}

/** Roles with their latest run and live review counts, for the overview. */
export async function overview(orgId: string) {
  const { requisitions } = await import("@db/schema");
  const roles = await db
    .select({ id: requisitions.id, code: requisitions.code, title: requisitions.title })
    .from(requisitions)
    .where(and(eq(requisitions.orgId, orgId), eq(requisitions.status, "approved")))
    .orderBy(desc(requisitions.createdAt))
    .limit(100);
  const ids = roles.map((r) => r.id);
  const runs = ids.length
    ? await db
        .selectDistinctOn([matchEvalRuns.requisitionId], {
          requisitionId: matchEvalRuns.requisitionId,
          id: matchEvalRuns.id,
          status: matchEvalRuns.status,
          createdAt: matchEvalRuns.createdAt,
          after: matchEvalRuns.confidenceAfter,
        })
        .from(matchEvalRuns)
        .where(and(eq(matchEvalRuns.orgId, orgId), inArray(matchEvalRuns.requisitionId, ids)))
        .orderBy(matchEvalRuns.requisitionId, desc(matchEvalRuns.createdAt))
    : [];
  const { rolesByReviews } = await import("./quality.server");
  const counts = ids.length ? await rolesByReviews(orgId, ids, 100) : [];
  const run = new Map(runs.map((r) => [r.requisitionId, r]));
  const count = new Map(counts.map((c) => [c.requisitionId, c]));
  return roles.map((r) => {
    const last = run.get(r.id);
    const after = last?.after as RoleMeasure | null | undefined;
    return {
      requisitionId: r.id,
      code: r.code,
      title: r.title,
      reviews: count.get(r.id)?.reviews ?? 0,
      down: count.get(r.id)?.down ?? 0,
      lastRun: last
        ? {
            id: last.id,
            status: last.status,
            createdAt: last.createdAt.toISOString(),
            agreement: after?.verdict?.p ?? null,
          }
        : null,
    };
  });
}
