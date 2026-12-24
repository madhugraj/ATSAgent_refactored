/**
 * Match evaluation, phase 5 (docs/match-evaluation-plan.md §6, §11):
 * calibration of "% sure" per organisation and layer, outcome linking, and the
 * monthly matching-quality trend for the HR head.
 *
 * Calibration: each answer keeps the confidence shown for its question; once a
 * layer has CALIBRATION_MIN counted answers, the nightly sweep fits an
 * isotonic map from shown confidence to how often reviewers agreed, and
 * matchConfidence applies it. Every query carries the organisation.
 */
import { and, desc, eq, gte, inArray, isNotNull, isNull, sql } from "drizzle-orm";

import { applications, matchCalibrations, matchReviewAnswers, matchReviews } from "@db/schema";
import {
  CALIBRATION_MIN,
  CONFIDENCE_VERSION,
  calibrationLayer,
  isotonicFit,
  outcomeOf,
  qualityTrend,
  type Calibration,
  type CalibrationLayer,
} from "@/lib/match-confidence";
import { isDispute, type ReviewLayer } from "@/lib/match-review";
import { db } from "../db";

type AiValue = { value?: string } | null;
const LAYERS: CalibrationLayer[] = ["parse", "retrieval", "scoring"];

/** Fit (or refit) each layer with enough answers; returns the layers fitted. */
export async function fitCalibration(orgId: string): Promise<CalibrationLayer[]> {
  const rows = await db
    .select({
      layer: matchReviewAnswers.layer,
      key: matchReviewAnswers.itemKey,
      answer: matchReviewAnswers.answer,
      ai: matchReviewAnswers.aiValue,
      weight: matchReviewAnswers.weight,
      confidence: matchReviewAnswers.confidence,
      reviewer: matchReviews.reviewerUserId,
    })
    .from(matchReviewAnswers)
    .innerJoin(
      matchReviews,
      and(eq(matchReviews.id, matchReviewAnswers.reviewId), eq(matchReviews.orgId, orgId)),
    )
    .where(
      and(
        eq(matchReviewAnswers.orgId, orgId),
        isNotNull(matchReviewAnswers.confidence),
        eq(matchReviewAnswers.excluded, false),
        sql`${matchReviewAnswers.weight} > 0`,
      ),
    )
    .orderBy(desc(matchReviewAnswers.createdAt))
    .limit(20000);
  const { reviewerWeightsOf } = await import("./reviewers.server");
  const rw = await reviewerWeightsOf(orgId);
  const fitted: CalibrationLayer[] = [];
  for (const layer of LAYERS) {
    const xs = rows.filter((r) => calibrationLayer(r.layer) === layer);
    if (xs.length < CALIBRATION_MIN) continue;
    const points = isotonicFit(
      xs.map((r) => ({
        x: Number(r.confidence),
        y: isDispute(r.layer as ReviewLayer, r.key, r.answer, (r.ai as AiValue)?.value ?? null)
          ? 0
          : 1,
        w: Number(r.weight) * (r.reviewer ? (rw.get(r.reviewer) ?? 1) : 1),
      })),
    );
    await db
      .insert(matchCalibrations)
      .values({ orgId, layer, points, answers: xs.length, version: CONFIDENCE_VERSION })
      .onConflictDoUpdate({
        target: [matchCalibrations.orgId, matchCalibrations.layer],
        set: { points, answers: xs.length, version: CONFIDENCE_VERSION, fittedAt: new Date() },
      });
    fitted.push(layer);
  }
  return fitted;
}

/** The organisation's calibration maps for the current confidence rules. */
export async function calibrationsFor(
  orgId: string,
): Promise<Partial<Record<CalibrationLayer, Calibration>>> {
  const rows = await db
    .select({ layer: matchCalibrations.layer, points: matchCalibrations.points })
    .from(matchCalibrations)
    .where(
      and(
        eq(matchCalibrations.orgId, orgId),
        // A map fitted under older rules no longer describes today's figures.
        eq(matchCalibrations.version, CONFIDENCE_VERSION),
      ),
    );
  return Object.fromEntries(rows.map((r) => [r.layer, r.points]));
}

/** Monthly matching quality, the outcome link, and calibration status. */
export async function matchTrend(orgId: string, months = 6) {
  const since = new Date();
  since.setUTCMonth(since.getUTCMonth() - (months - 1), 1);
  since.setUTCHours(0, 0, 0, 0);
  const reviews = await db
    .select({
      id: matchReviews.id,
      verdict: matchReviews.verdict,
      subjectKind: matchReviews.subjectKind,
      candidateId: matchReviews.candidateId,
      requisitionId: matchReviews.requisitionId,
      createdAt: matchReviews.createdAt,
    })
    .from(matchReviews)
    .where(
      and(
        eq(matchReviews.orgId, orgId),
        isNull(matchReviews.staleAt),
        gte(matchReviews.createdAt, since),
      ),
    )
    .limit(20000);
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
        .where(
          and(
            eq(matchReviewAnswers.orgId, orgId),
            inArray(matchReviewAnswers.reviewId, ids.slice(0, 5000)),
            sql`${matchReviewAnswers.weight} > 0`,
          ),
        )
    : [];
  // Outcomes: where the candidate went next on that role.
  const cands = [...new Set(reviews.map((r) => r.candidateId))];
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
  const month = (d: Date) => d.toISOString().slice(0, 7);
  const byReview = new Map(reviews.map((r) => [r.id, month(r.createdAt)]));
  const trend = qualityTrend(
    reviews.map((r) => {
      const s = stage.get(`${r.candidateId}|${r.requisitionId}`);
      return {
        month: month(r.createdAt),
        verdict: r.verdict as "up" | "down" | null,
        shown: r.subjectKind !== "unsurfaced",
        outcome: s ? outcomeOf(s) : null,
      };
    }),
    answers.map((a) => ({
      month: byReview.get(a.reviewId) ?? "",
      layer: a.layer,
      agreed: !isDispute(a.layer as ReviewLayer, a.key, a.answer, (a.ai as AiValue)?.value ?? null),
      weight: Number(a.weight),
    })),
  );
  const cal = await db
    .select({
      layer: matchCalibrations.layer,
      answers: matchCalibrations.answers,
      fittedAt: matchCalibrations.fittedAt,
      version: matchCalibrations.version,
    })
    .from(matchCalibrations)
    .where(eq(matchCalibrations.orgId, orgId));
  const [counts] = await db
    .select({
      parse: sql<number>`count(*) filter (where ${matchReviewAnswers.layer} = 'parse')::int`,
      retrieval: sql<number>`count(*) filter (where ${matchReviewAnswers.layer} in ('retrieval','rank'))::int`,
      scoring: sql<number>`count(*) filter (where ${matchReviewAnswers.layer} = 'scoring')::int`,
    })
    .from(matchReviewAnswers)
    .where(
      and(
        eq(matchReviewAnswers.orgId, orgId),
        isNotNull(matchReviewAnswers.confidence),
        eq(matchReviewAnswers.excluded, false),
        sql`${matchReviewAnswers.weight} > 0`,
      ),
    );
  return {
    trend,
    calibration: LAYERS.map((layer) => {
      const c = cal.find((x) => x.layer === layer && x.version === CONFIDENCE_VERSION);
      return {
        layer,
        calibrated: Boolean(c),
        answers: counts?.[layer] ?? 0,
        needed: CALIBRATION_MIN,
        fittedAt: c?.fittedAt.toISOString() ?? null,
      };
    }),
  };
}
