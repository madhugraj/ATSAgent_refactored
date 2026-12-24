/**
 * Match reviews (docs/match-evaluation-plan.md §7.2, phase 1): a recruiter's
 * thumbs up or down on a matching result and the short "What's wrong?" form.
 * They judge the AI only — nothing here moves a candidate or contacts anyone.
 *
 * Gated on matching.pool and a recruiter-side role: hiring managers are not
 * asked (decision 4). Every query is org-scoped in reviews.server.ts and a
 * client-supplied requisition id passes assertRequisitionInOrg first.
 */
import { createServerFn } from "@tanstack/react-start";
import { and, eq } from "drizzle-orm";
import { z } from "zod";

import { copilotMessages } from "@db/schema";
import { db } from "../server/db";
import type { AnswerInput } from "./match-review";

import { assertRole, requireOrg, type AppRole } from "./auth.middleware";
import { requireCapability } from "./capabilities.server";

/** Recruiters, HR head and CBO (and owners): the people who run matching. */
const REVIEWERS: AppRole[] = ["recruiter", "hr_head", "president_cbo"];

const Subject = z.object({
  requisitionId: z.string().uuid(),
  candidateId: z.string().uuid(),
  subjectKind: z.enum(["pipeline_score", "pool_rank", "unsurfaced"]),
});

const Answer = z.object({
  layer: z.enum(["parse", "retrieval", "scoring", "rank"]),
  key: z.string().min(1).max(120),
  answer: z.string().min(1).max(40),
  reasonCode: z.string().max(40).nullish(),
  claimId: z.string().uuid().nullish(),
  correctedValue: z.string().trim().max(500).nullish(),
  note: z.string().trim().max(1000).nullish(),
});

async function guard(context: { userId: string; orgId: string }, requisitionId: string) {
  await assertRole(context.userId, context.orgId, REVIEWERS);
  const { assertRequisitionInOrg } = await import("../server/guards");
  await assertRequisitionInOrg(requisitionId, context.orgId);
}

/** The review form for one result, built on the server from this JD and this CV. */
export const getReviewForm = createServerFn({ method: "POST" })
  .middleware([requireOrg, requireCapability("matching.pool")])
  .validator((d: unknown) => Subject.parse(d))
  .handler(async ({ data, context }) => {
    await guard(context, data.requisitionId);
    const { buildReviewForm } = await import("../server/match-eval/reviews.server");
    return buildReviewForm(context.orgId, context.userId, data);
  });

/** Thumbs up, thumbs down, or clear (null) on one result. */
export const recordMatchVerdict = createServerFn({ method: "POST" })
  .middleware([requireOrg, requireCapability("matching.pool")])
  .validator((d: unknown) =>
    Subject.extend({
      verdict: z.enum(["up", "down"]).nullable(),
      /** The workbench run this verdict is given in, if any. */
      evalRunId: z.string().uuid().nullish(),
    }).parse(d),
  )
  .handler(async ({ data, context }) => {
    await guard(context, data.requisitionId);
    const { recordVerdict } = await import("../server/match-eval/reviews.server");
    const { verdict, evalRunId, ...ref } = data;
    return recordVerdict(context, ref, verdict, { evalRunId: evalRunId ?? null });
  });

/** Save the "What's wrong?" answers (fixed choices only). */
export const saveReviewAnswers = createServerFn({ method: "POST" })
  .middleware([requireOrg, requireCapability("matching.pool")])
  .validator((d: unknown) =>
    Subject.extend({
      verdict: z.enum(["up", "down"]),
      answers: z.array(Answer).max(80),
      durationMs: z.number().int().min(0).max(86_400_000).nullable(),
      /** The chat answer whose review Aditi filled in, when the review started there. */
      copilotMessageId: z.string().uuid().nullish(),
      /** The workbench run this review is given in, if any. */
      evalRunId: z.string().uuid().nullish(),
    }).parse(d),
  )
  .handler(async ({ data, context }) => {
    await guard(context, data.requisitionId);
    const { saveAnswers } = await import("../server/match-eval/reviews.server");
    const { verdict, answers, durationMs, copilotMessageId, evalRunId, ...ref } = data;
    // What Aditi proposed is read from the person's own stored message, never the client.
    let prefill: AnswerInput[] | null = null;
    if (copilotMessageId) {
      const [msg] = await db
        .select({ review: copilotMessages.review })
        .from(copilotMessages)
        .where(
          and(
            eq(copilotMessages.id, copilotMessageId),
            eq(copilotMessages.orgId, context.orgId),
            eq(copilotMessages.userId, context.userId),
          ),
        )
        .limit(1);
      const d = msg?.review?.draft;
      if (
        d &&
        d.requisitionId === ref.requisitionId &&
        d.candidateId === ref.candidateId &&
        d.subjectKind === ref.subjectKind
      )
        prefill = d.answers;
    }
    return saveAnswers(context, ref, {
      verdict,
      answers,
      durationMs,
      prefill,
      evalRunId: evalRunId ?? null,
    });
  });

/** My live verdicts on one role, so the thumbs show as set. */
export const listMyMatchVerdicts = createServerFn({ method: "POST" })
  .middleware([requireOrg, requireCapability("matching.pool")])
  .validator((d: unknown) => z.object({ requisitionId: z.string().uuid() }).parse(d))
  .handler(async ({ data, context }) => {
    await guard(context, data.requisitionId);
    const { listMyVerdicts } = await import("../server/match-eval/reviews.server");
    const rows = await listMyVerdicts(context.orgId, context.userId, data.requisitionId);
    return rows.map((r) => ({
      candidateId: r.candidateId,
      subjectKind: r.subjectKind,
      verdict: r.verdict,
    }));
  });

/** "Missing someone?": pool CVs not in this role's pipeline, by name or skill. */
export const findUnsurfacedCandidate = createServerFn({ method: "POST" })
  .middleware([requireOrg, requireCapability("matching.pool")])
  .validator((d: unknown) =>
    z
      .object({ requisitionId: z.string().uuid(), query: z.string().trim().min(2).max(80) })
      .parse(d),
  )
  .handler(async ({ data, context }) => {
    await guard(context, data.requisitionId);
    const { findUnsurfaced } = await import("../server/match-eval/reviews.server");
    return findUnsurfaced(context.orgId, data.requisitionId, data.query);
  });

/**
 * Confidence v1 for a role's results (plan §6), for the badges on Matching and
 * Shortlists. Anyone who can open those pages sees it; nothing here is a review.
 */
export const getMatchConfidence = createServerFn({ method: "POST" })
  .middleware([requireOrg, requireCapability("matching.pool")])
  .validator((d: unknown) =>
    z
      .object({
        requisitionId: z.string().uuid(),
        candidateIds: z.array(z.string().uuid()).max(120),
      })
      .parse(d),
  )
  .handler(async ({ data, context }) => {
    const { assertRequisitionInOrg } = await import("../server/guards");
    await assertRequisitionInOrg(data.requisitionId, context.orgId);
    const { matchConfidence } = await import("../server/match-eval/confidence.server");
    const map = await matchConfidence(context.orgId, data.requisitionId, data.candidateIds);
    return Object.fromEntries(map);
  });
