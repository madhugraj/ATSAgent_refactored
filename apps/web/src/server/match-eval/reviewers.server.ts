/**
 * Reviewer weights, the regression set and the confidence backfill
 * (docs/match-evaluation-plan.md §8, §9, §6). Fitted in the nightly sweep,
 * each organisation inside withOrg; every query carries the organisation.
 */
import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";

import {
  applications,
  matchEvalCases,
  matchEvalRegressions,
  matchReviewAnswers,
  matchReviewerWeights,
  matchReviews,
} from "@db/schema";
import { outcomeOf } from "@/lib/match-confidence";
import { cohenKappa, reviewerWeight } from "@/lib/match-fixes";
import { isDispute, type ReviewLayer, type ReviewSubject } from "@/lib/match-review";
import { db } from "../db";
import { log } from "../log";

type AiValue = { value?: string } | null;
const NIL = "00000000-0000-0000-0000-000000000000";

/* ---------------------------------------------------------- reviewer weight */

/** Fit every reviewer's weight from overlaps (kappa) and hiring outcomes. */
export async function fitReviewerWeights(orgId: string): Promise<number> {
  const rows = await db
    .select({
      reviewer: matchReviews.reviewerUserId,
      candidateId: matchReviews.candidateId,
      requisitionId: matchReviews.requisitionId,
      subjectKind: matchReviews.subjectKind,
      layer: matchReviewAnswers.layer,
      key: matchReviewAnswers.itemKey,
      answer: matchReviewAnswers.answer,
    })
    .from(matchReviewAnswers)
    .innerJoin(
      matchReviews,
      and(eq(matchReviews.id, matchReviewAnswers.reviewId), eq(matchReviews.orgId, orgId)),
    )
    .where(and(eq(matchReviewAnswers.orgId, orgId), isNull(matchReviews.staleAt)))
    .limit(20000);
  const byQuestion = new Map<string, Map<string, string>>();
  for (const r of rows) {
    if (!r.reviewer) continue;
    const q = `${r.requisitionId}|${r.candidateId}|${r.subjectKind}|${r.layer}|${r.key}`;
    const m = byQuestion.get(q) ?? new Map<string, string>();
    m.set(r.reviewer, r.answer);
    byQuestion.set(q, m);
  }
  const pairs = new Map<string, [string, string][]>();
  for (const m of byQuestion.values()) {
    if (m.size < 2) continue;
    for (const [a, va] of m)
      for (const [b, vb] of m) if (a !== b) pairs.set(a, [...(pairs.get(a) ?? []), [va, vb]]);
  }
  // Outcomes: thumbs on shown results whose candidate has since moved on.
  const verdicts = await db
    .select({
      reviewer: matchReviews.reviewerUserId,
      verdict: matchReviews.verdict,
      candidateId: matchReviews.candidateId,
      requisitionId: matchReviews.requisitionId,
    })
    .from(matchReviews)
    .where(
      and(
        eq(matchReviews.orgId, orgId),
        isNull(matchReviews.staleAt),
        sql`${matchReviews.subjectKind} <> 'unsurfaced'`,
        sql`${matchReviews.verdict} is not null`,
        sql`${matchReviews.reviewerUserId} is not null`,
      ),
    )
    .limit(20000);
  const cands = [...new Set(verdicts.map((v) => v.candidateId))];
  const apps = cands.length
    ? await db
        .select({
          candidateId: applications.candidateId,
          requisitionId: applications.requisitionId,
          stage: applications.stage,
        })
        .from(applications)
        .where(
          and(
            eq(applications.orgId, orgId),
            inArray(applications.candidateId, cands.slice(0, 5000)),
          ),
        )
    : [];
  const stage = new Map(apps.map((a) => [`${a.candidateId}|${a.requisitionId}`, a.stage]));
  const outcomes = new Map<string, { n: number; agreed: number }>();
  for (const v of verdicts) {
    const s = stage.get(`${v.candidateId}|${v.requisitionId}`);
    const o = s ? outcomeOf(s) : null;
    if (o === null || !v.reviewer) continue;
    const cur = outcomes.get(v.reviewer) ?? { n: 0, agreed: 0 };
    cur.n++;
    if ((v.verdict === "up") === o) cur.agreed++;
    outcomes.set(v.reviewer, cur);
  }
  const reviewers = new Set([...pairs.keys(), ...outcomes.keys()]);
  for (const userId of reviewers) {
    const p = pairs.get(userId) ?? [];
    const o = outcomes.get(userId);
    const kappa = cohenKappa(p);
    const agreement = o && o.n ? o.agreed / o.n : null;
    const weight = reviewerWeight({
      overlaps: p.length,
      kappa,
      outcomes: o?.n ?? 0,
      outcomeAgreement: agreement,
    });
    const values = {
      overlaps: p.length,
      kappa: kappa === null ? null : kappa.toFixed(3),
      outcomes: o?.n ?? 0,
      outcomeAgreement: agreement === null ? null : agreement.toFixed(3),
      weight: weight.toFixed(2),
      updatedAt: new Date(),
    };
    await db
      .insert(matchReviewerWeights)
      .values({ orgId, userId, ...values })
      .onConflictDoUpdate({
        target: [matchReviewerWeights.orgId, matchReviewerWeights.userId],
        set: values,
      });
  }
  return reviewers.size;
}

/** Each reviewer's weight (1 when not yet fitted). */
export async function reviewerWeightsOf(orgId: string): Promise<Map<string, number>> {
  const rows = await db
    .select({ userId: matchReviewerWeights.userId, weight: matchReviewerWeights.weight })
    .from(matchReviewerWeights)
    .where(eq(matchReviewerWeights.orgId, orgId));
  return new Map(rows.map((r) => [r.userId, Number(r.weight)]));
}

export async function reviewerWeightList(orgId: string) {
  const rows = await db
    .select()
    .from(matchReviewerWeights)
    .where(eq(matchReviewerWeights.orgId, orgId))
    .orderBy(asc(matchReviewerWeights.weight))
    .limit(200);
  return rows.map((r) => ({
    userId: r.userId,
    overlaps: r.overlaps,
    kappa: r.kappa === null ? null : Number(r.kappa),
    outcomes: r.outcomes,
    outcomeAgreement: r.outcomeAgreement === null ? null : Number(r.outcomeAgreement),
    weight: Number(r.weight),
  }));
}

/* ----------------------------------------------------------- regression set */

/** Corrections from an approved batch join the organisation's regression set. */
export async function addCasesFromBatch(orgId: string, batchId: string): Promise<number> {
  const rows = await db
    .select({
      id: matchReviewAnswers.id,
      layer: matchReviewAnswers.layer,
      key: matchReviewAnswers.itemKey,
      answer: matchReviewAnswers.answer,
      ai: matchReviewAnswers.aiValue,
      candidateId: matchReviews.candidateId,
      requisitionId: matchReviews.requisitionId,
      subjectKind: matchReviews.subjectKind,
    })
    .from(matchReviewAnswers)
    .innerJoin(
      matchReviews,
      and(eq(matchReviews.id, matchReviewAnswers.reviewId), eq(matchReviews.orgId, orgId)),
    )
    .where(
      and(
        eq(matchReviewAnswers.orgId, orgId),
        eq(matchReviewAnswers.batchId, batchId),
        eq(matchReviewAnswers.excluded, false),
        sql`${matchReviewAnswers.weight} > 0`,
      ),
    );
  const cases = rows.filter((r) =>
    isDispute(r.layer as ReviewLayer, r.key, r.answer, (r.ai as AiValue)?.value ?? null),
  );
  if (!cases.length) return 0;
  const inserted = await db
    .insert(matchEvalCases)
    .values(
      cases.map((r) => ({
        orgId,
        requisitionId: r.requisitionId,
        candidateId: r.candidateId,
        subjectKind: r.subjectKind,
        layer: r.layer,
        itemKey: r.key,
        expected: r.answer,
        aiAtReview: (r.ai as AiValue)?.value ?? null,
        sourceAnswerId: r.id,
      })),
    )
    .onConflictDoNothing()
    .returning({ id: matchEvalCases.id });
  return inserted.length;
}

/**
 * Run the regression set: rebuild each case's question from today's stored
 * result (no AI) and count the cases where the system now agrees with the
 * reviewer's correction. A result no longer on record is skipped.
 */
export async function runRegression(orgId: string, max = 300) {
  const cases = await db
    .select()
    .from(matchEvalCases)
    .where(eq(matchEvalCases.orgId, orgId))
    .orderBy(desc(matchEvalCases.createdAt))
    .limit(max);
  const { buildReviewForm } = await import("./reviews.server");
  const forms = new Map<string, Map<string, string | null> | null>();
  const byLayer: Record<string, { cases: number; passing: number }> = {};
  let passing = 0;
  let checked = 0;
  for (const c of cases) {
    const k = `${c.requisitionId}|${c.candidateId}|${c.subjectKind}`;
    if (!forms.has(k)) {
      try {
        const f = await buildReviewForm(orgId, NIL, {
          requisitionId: c.requisitionId,
          candidateId: c.candidateId,
          subjectKind: c.subjectKind as ReviewSubject,
        });
        forms.set(k, new Map(f.items.map((i) => [`${i.layer}|${i.key}`, i.ai])));
      } catch {
        forms.set(k, null);
      }
    }
    const items = forms.get(k);
    const qk = `${c.layer}|${c.itemKey}`;
    if (!items?.has(qk)) continue;
    checked++;
    const pass = !isDispute(c.layer as ReviewLayer, c.itemKey, c.expected, items.get(qk) ?? null);
    const l = (byLayer[c.layer] ??= { cases: 0, passing: 0 });
    l.cases++;
    if (pass) {
      l.passing++;
      passing++;
    }
  }
  await db.insert(matchEvalRegressions).values({
    orgId,
    cases: cases.length,
    checked,
    passing,
    byLayer,
  });
  return { cases: cases.length, checked, passing, byLayer };
}

export async function regressionHistory(orgId: string) {
  const rows = await db
    .select()
    .from(matchEvalRegressions)
    .where(eq(matchEvalRegressions.orgId, orgId))
    .orderBy(desc(matchEvalRegressions.runAt))
    .limit(10);
  return rows.map((r) => ({
    runAt: r.runAt.toISOString(),
    cases: r.cases,
    checked: r.checked,
    passing: r.passing,
    byLayer: r.byLayer,
  }));
}

/* ------------------------------------------------------- confidence backfill */

/**
 * Fill in the confidence for answers saved before it was stored, from the
 * same stored result (only reviews that are not stale, so the result is the
 * one the reviewer saw), marked "reconstructed". Returns answers filled.
 */
export async function backfillAnswerConfidence(orgId: string, max = 500): Promise<number> {
  const rows = await db
    .select({
      id: matchReviewAnswers.id,
      layer: matchReviewAnswers.layer,
      key: matchReviewAnswers.itemKey,
      candidateId: matchReviews.candidateId,
      requisitionId: matchReviews.requisitionId,
      subjectKind: matchReviews.subjectKind,
    })
    .from(matchReviewAnswers)
    .innerJoin(
      matchReviews,
      and(eq(matchReviews.id, matchReviewAnswers.reviewId), eq(matchReviews.orgId, orgId)),
    )
    .where(
      and(
        eq(matchReviewAnswers.orgId, orgId),
        isNull(matchReviewAnswers.confidence),
        isNull(matchReviews.staleAt),
      ),
    )
    .limit(max);
  const { buildReviewForm } = await import("./reviews.server");
  const forms = new Map<string, Map<string, number | null | undefined> | null>();
  let filled = 0;
  for (const r of rows) {
    const k = `${r.requisitionId}|${r.candidateId}|${r.subjectKind}`;
    if (!forms.has(k)) {
      try {
        const f = await buildReviewForm(orgId, NIL, {
          requisitionId: r.requisitionId,
          candidateId: r.candidateId,
          subjectKind: r.subjectKind,
        });
        forms.set(k, new Map(f.items.map((i) => [`${i.layer}|${i.key}`, i.confidence])));
      } catch (e) {
        log.warn("match_eval.backfill_form_failed", { org_id: orgId, error: e as Error });
        forms.set(k, null);
      }
    }
    const c = forms.get(k)?.get(`${r.layer}|${r.key}`);
    if (c === null || c === undefined) continue;
    await db
      .update(matchReviewAnswers)
      .set({ confidence: c.toFixed(3), confidenceKind: "reconstructed" })
      .where(and(eq(matchReviewAnswers.id, r.id), eq(matchReviewAnswers.orgId, orgId)));
    filled++;
  }
  return filled;
}
