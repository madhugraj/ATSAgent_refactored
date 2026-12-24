/**
 * How good matching is, from recruiters' reviews (docs/match-evaluation-plan.md
 * §7.4, §8): per role, the thumbs, where people say the AI goes wrong, the
 * questions they dispute most, the CVs they report as missed, and the answers
 * that do not count. Read by Aditi's match_quality tool and the workbench.
 *
 * Only live reviews count (a review of an older score version is stale). Every
 * query carries the organisation.
 */
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";

import { matchReviewAnswers, matchReviews, requisitions } from "@db/schema";
import {
  isDispute,
  questionLabel,
  MISSED_REASONS,
  NOT_BELONG_REASONS,
  type ReviewLayer,
} from "@/lib/match-review";
import { db } from "../db";

const LAYER_WORDS: Record<ReviewLayer, string> = {
  retrieval: "the wrong CVs were brought (or good ones missed)",
  scoring: "the score",
  rank: "the ranking",
  parse: "the CV was misread",
};

const REASON_LABEL = new Map<string, string>(
  [...MISSED_REASONS, ...NOT_BELONG_REASONS].map((r) => [r.key, r.label]),
);

export type RoleQuality = {
  reviews: number;
  up: number;
  down: number;
  reviewers: number;
  /** From the thumbs, from overrides and shortlist decisions, from chat with Aditi. */
  bySource: { thumbs: number; decisions: number; missedReports: number; viaAditi: number };
  /** Disputed answers per layer, most first, in plain words. */
  whereWrong: { layer: ReviewLayer; what: string; disputes: number }[];
  /** The questions people disagree with the AI on most. */
  topDisputed: { question: string; aiSaid: string | null; disputes: number; notCounted: number }[];
  /** CVs people say the agents should have brought, with why. */
  missed: { reported: number; reasons: { reason: string; count: number }[] };
  /** Answers saved but not counted: a correction without the CV line. */
  notCounted: number;
  /** Answers from rushed reviews (under 5 s), counted at half weight. */
  rushed: number;
  /** Reviews Aditi filled in: how many of her answers the person kept as she proposed. */
  aditi: { reviews: number; answersProposed: number; answersKept: number };
};

type AnswerRow = {
  reviewId: string;
  layer: ReviewLayer;
  key: string;
  answer: string;
  ai: { value?: string | null; label?: string } | null;
  weight: string;
  reasonCode: string | null;
};

/** Pure: the summary from one role's live reviews and their answers (unit-tested). */
export function summariseQuality(
  reviews: {
    id: string;
    verdict: "up" | "down" | null;
    entry: string;
    reviewerUserId: string | null;
    prefill: { layer: string; key: string; answer: string }[] | null;
  }[],
  answers: AnswerRow[],
): RoleQuality {
  const layerCount = new Map<ReviewLayer, number>();
  const items = new Map<
    string,
    { question: string; aiSaid: string | null; disputes: number; notCounted: number }
  >();
  const reasons = new Map<string, number>();
  let notCounted = 0;
  let rushed = 0;
  const missedReviews = new Set<string>();
  for (const a of answers) {
    const ai = a.ai?.value ?? null;
    const w = Number(a.weight);
    if (w === 0) notCounted++;
    else if (w < 1) rushed++;
    if (a.key === "belongs" && ai === "Not shown" && a.answer === "yes") {
      missedReviews.add(a.reviewId);
      const r = REASON_LABEL.get(a.reasonCode ?? "") ?? "No reason given";
      reasons.set(r, (reasons.get(r) ?? 0) + 1);
    }
    if (!isDispute(a.layer, a.key, a.answer, ai)) continue;
    layerCount.set(a.layer, (layerCount.get(a.layer) ?? 0) + 1);
    const k = `${a.layer}|${a.key}`;
    const cur = items.get(k) ?? {
      question: questionLabel(a.key, a.ai?.label).slice(0, 160),
      aiSaid: ai,
      disputes: 0,
      notCounted: 0,
    };
    cur.disputes++;
    if (w === 0) cur.notCounted++;
    items.set(k, cur);
  }
  // How many of Aditi's proposed answers the person saved unchanged.
  const saved = new Map(answers.map((a) => [`${a.reviewId}|${a.layer}|${a.key}`, a.answer]));
  let proposed = 0;
  let kept = 0;
  const viaAditi = reviews.filter((r) => r.prefill?.length);
  for (const r of viaAditi)
    for (const p of r.prefill!) {
      proposed++;
      if (saved.get(`${r.id}|${p.layer}|${p.key}`) === p.answer) kept++;
    }
  return {
    reviews: reviews.length,
    up: reviews.filter((r) => r.verdict === "up").length,
    down: reviews.filter((r) => r.verdict === "down").length,
    reviewers: new Set(reviews.map((r) => r.reviewerUserId).filter(Boolean)).size,
    bySource: {
      thumbs: reviews.filter((r) => r.entry === "thumb").length,
      decisions: reviews.filter((r) => r.entry === "decision").length,
      missedReports: reviews.filter((r) => r.entry === "missing").length,
      viaAditi: viaAditi.length,
    },
    whereWrong: [...layerCount]
      .sort((a, b) => b[1] - a[1])
      .map(([layer, disputes]) => ({ layer, what: LAYER_WORDS[layer], disputes })),
    topDisputed: [...items.values()].sort((a, b) => b.disputes - a.disputes).slice(0, 8),
    missed: {
      reported: missedReviews.size,
      reasons: [...reasons]
        .sort((a, b) => b[1] - a[1])
        .map(([reason, count]) => ({ reason, count })),
    },
    notCounted,
    rushed,
    aditi: { reviews: viaAditi.length, answersProposed: proposed, answersKept: kept },
  };
}

/** One role's quality from its live reviews. */

/** A role's live reviews in plain words; with a run, only the reviews given in it. */
export async function roleQuality(
  orgId: string,
  requisitionId: string,
  runId: string | null = null,
): Promise<RoleQuality> {
  const reviews = await db
    .select({
      id: matchReviews.id,
      verdict: matchReviews.verdict,
      entry: matchReviews.entry,
      reviewerUserId: matchReviews.reviewerUserId,
      prefill: matchReviews.prefill,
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
    .orderBy(desc(matchReviews.updatedAt))
    .limit(2000);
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
          reasonCode: matchReviewAnswers.reasonCode,
        })
        .from(matchReviewAnswers)
        .where(and(eq(matchReviewAnswers.orgId, orgId), inArray(matchReviewAnswers.reviewId, ids)))
    : [];
  return summariseQuality(
    reviews.map((r) => ({ ...r, verdict: r.verdict as "up" | "down" | null })),
    answers.map((a) => ({
      ...a,
      layer: a.layer as ReviewLayer,
      ai: a.ai as AnswerRow["ai"],
      weight: String(a.weight),
    })),
  );
}

/** Roles with the most reviews, with their thumbs, for "where is matching weakest?". */
export async function rolesByReviews(orgId: string, requisitionIds: string[] | null, limit = 8) {
  const rows = await db
    .select({
      requisitionId: matchReviews.requisitionId,
      code: requisitions.code,
      title: requisitions.title,
      reviews: sql<number>`count(*)::int`,
      up: sql<number>`count(*) filter (where ${matchReviews.verdict} = 'up')::int`,
      down: sql<number>`count(*) filter (where ${matchReviews.verdict} = 'down')::int`,
      missed: sql<number>`count(*) filter (where ${matchReviews.entry} = 'missing')::int`,
    })
    .from(matchReviews)
    .innerJoin(
      requisitions,
      and(eq(requisitions.id, matchReviews.requisitionId), eq(requisitions.orgId, orgId)),
    )
    .where(
      and(
        eq(matchReviews.orgId, orgId),
        isNull(matchReviews.staleAt),
        requisitionIds ? inArray(matchReviews.requisitionId, requisitionIds) : undefined,
      ),
    )
    .groupBy(matchReviews.requisitionId, requisitions.code, requisitions.title)
    .orderBy(
      desc(sql`count(*) filter (where ${matchReviews.verdict} = 'down')`),
      desc(sql`count(*)`),
    )
    .limit(limit);
  return rows;
}
