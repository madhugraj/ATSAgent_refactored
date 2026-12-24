/**
 * Aditi and match reviews (docs/match-evaluation-plan.md §7.4).
 *
 * - match_quality: how good matching is for a role, from recruiters' reviews.
 * - match_review_form: the review questions for one candidate on one role,
 *   exactly as the review sheet asks them.
 * - propose_match_review: Aditi fills in that form from what the person said.
 *   It is only a proposal: the person opens the review sheet with her answers,
 *   checks them and presses Save. Aditi never saves a review herself.
 *
 * Offered only to the people who review matching (recruiters, HR head, CBO,
 * owners) in organisations with the matching pool, and only on roles the
 * person can see. Every query carries the organisation.
 */
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";

import { requisitions } from "@db/schema";
import type { CopilotScope } from "@/lib/copilot-scope";
import type { AnswerInput, ChatReviewTarget, ReviewDraft } from "@/lib/match-review";
import { db } from "../db";
import type { CopilotCtx } from "./data.server";
import { reqScope } from "./data.server";

/** The people who review matching: the same as the thumbs on the pages. */
export const canReviewMatching = (s: CopilotScope) =>
  s.tier === "leadership" || s.tier === "recruiter";

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/** The candidate id from a page path a tool returned (/candidates/<id>). */
export function candidateFromPage(page: string): string | null {
  const m = /\/candidates\/([0-9a-f-]{36})/i.exec(page.trim()) ?? UUID.exec(page.trim());
  return m ? (m[1] ?? m[0]).toLowerCase() : null;
}

async function roleByCode(ctx: CopilotCtx, code: string) {
  const [r] = await db
    .select({ id: requisitions.id, code: requisitions.code, title: requisitions.title })
    .from(requisitions)
    .where(and(reqScope(ctx), sql`lower(${requisitions.code}) = lower(${code.trim()})`))
    .limit(1);
  return r ?? null;
}

async function matchingOn(orgId: string): Promise<boolean> {
  const { capabilitiesOf } = await import("@/lib/capabilities.server");
  return (await capabilitiesOf(orgId)).includes("matching.pool");
}

const NOT_ON = {
  found: false,
  note: "Match reviews need JD ↔ CV matching, which this organisation does not have.",
};

export const MatchQualityInput = z.object({ code: z.string().min(1).max(40).optional() });

/** match_quality: one role in detail, or the roles with the most reviews. */
export async function matchQuality(ctx: CopilotCtx, input: { code?: string }) {
  if (!(await matchingOn(ctx.orgId))) return NOT_ON;
  const { roleQuality, rolesByReviews } = await import("../match-eval/quality.server");
  if (!input.code) {
    const roles = await rolesByReviews(ctx.orgId, null);
    return {
      found: true,
      roles: roles.map((r) => ({
        code: r.code,
        title: r.title,
        page: `/requisitions/${r.requisitionId}`,
        reviews: r.reviews,
        up: r.up,
        down: r.down,
        missedCvsReported: r.missed,
      })),
      note: roles.length
        ? "Live reviews only (a review of an older score no longer counts)."
        : "No one has reviewed a matching result yet. Recruiters review with the thumbs on JD ↔ CV matching and Shortlists.",
    };
  }
  const r = await roleByCode(ctx, input.code);
  if (!r) return { found: false, note: "No requisition with that code that this person can see." };
  const q = await roleQuality(ctx.orgId, r.id);
  return {
    found: true,
    code: r.code,
    title: r.title,
    page: `/requisitions/${r.id}`,
    shortlistPage: `/shortlists/${r.id}`,
    ...q,
    note:
      q.reviews === 0
        ? "No reviews for this role yet."
        : "Reviews judge the AI only. Answers without the CV line, and rushed ones, count for less (notCounted, rushed). Nothing here has been used for training.",
  };
}

export const ReviewFormInput = z.object({
  code: z.string().min(1).max(40),
  candidatePage: z.string().min(10).max(200),
});

async function resolve(ctx: CopilotCtx, code: string, candidatePage: string) {
  const r = await roleByCode(ctx, code);
  if (!r) throw new Error("No requisition with that code that this person can see.");
  const candidateId = candidateFromPage(candidatePage);
  if (!candidateId)
    throw new Error("Pass the candidate's page path exactly as a tool returned it.");
  const { subjectFor } = await import("../match-eval/reviews.server");
  const subjectKind = await subjectFor(ctx.orgId, r.id, candidateId);
  return { role: r, ref: { requisitionId: r.id, candidateId, subjectKind } };
}

/** match_review_form: the questions, choices and citable CV lines for one result. */
export async function matchReviewForm(
  ctx: CopilotCtx,
  input: { code: string; candidatePage: string },
) {
  if (!(await matchingOn(ctx.orgId))) return NOT_ON;
  const { role, ref } = await resolve(ctx, input.code, input.candidatePage);
  const { buildReviewForm } = await import("../match-eval/reviews.server");
  const form = await buildReviewForm(ctx.orgId, ctx.userId, ref);
  return {
    found: true,
    code: role.code,
    candidate: form.candidateLabel,
    judging:
      ref.subjectKind === "pipeline_score"
        ? "their pipeline match score"
        : ref.subjectKind === "pool_rank"
          ? "their talent-pool ranking"
          : "a CV the agents never showed for this role",
    builtFrom: form.builtFrom,
    questions: form.items.map((i) => ({
      layer: i.layer,
      key: i.key,
      question: i.label,
      aiSaid: i.ai,
      choices: i.options.map((o) => `${o.value} (${o.label})`),
      reasons: Object.fromEntries(
        Object.entries(i.reasonsFor).map(([a, rs]) => [a, rs.map((x) => `${x.key} (${x.label})`)]),
      ),
      needsCvLineFor: i.citeFor.filter((c) => c !== i.ai),
    })),
    cvLines: form.claims.slice(0, 60).map((c) => ({ id: c.id, line: c.label })),
  };
}

export const ProposeReviewInput = z.object({
  code: z.string().min(1).max(40),
  candidatePage: z.string().min(10).max(200),
  answers: z
    .array(
      z.object({
        layer: z.enum(["parse", "retrieval", "scoring", "rank"]),
        key: z.string().min(1).max(120),
        answer: z.string().min(1).max(40),
        reasonCode: z.string().max(40).nullish(),
        cvLineId: z.string().max(60).nullish(),
      }),
    )
    .min(1)
    .max(20),
});

/** propose_match_review: check her answers against the form and keep the draft for the person. */
export async function proposeMatchReview(
  ctx: CopilotCtx,
  input: z.infer<typeof ProposeReviewInput>,
): Promise<{ result: unknown; draft: ReviewDraft | null }> {
  if (!(await matchingOn(ctx.orgId))) return { result: NOT_ON, draft: null };
  const { ref } = await resolve(ctx, input.code, input.candidatePage);
  const { draftReview } = await import("../match-eval/reviews.server");
  const answers: AnswerInput[] = input.answers.map((a) => ({
    layer: a.layer,
    key: a.key,
    answer: a.answer,
    reasonCode: a.reasonCode ?? null,
    claimId: a.cvLineId && UUID.test(a.cvLineId) ? a.cvLineId : null,
  }));
  const { draft, dropped } = await draftReview(ctx.orgId, ctx.userId, ref, answers);
  if (!draft.answers.length)
    return {
      result: { proposed: false, dropped, note: "None of those answers fit the review form." },
      draft: null,
    };
  return {
    result: {
      proposed: true,
      answers: draft.answers.length,
      dropped,
      note: "The person sees a button to open the review with these answers; nothing is saved until they check it and press Save.",
    },
    draft,
  };
}

/** The candidates a ranked_shortlist answer listed, so the person can rate them in chat. */
export function shortlistTargets(out: unknown): ChatReviewTarget[] {
  const o = out as {
    ranked?: boolean;
    page?: string;
    candidates?: { name: string; page: string; scoreSource?: string }[];
  };
  const reqId = o.page ? /\/requisitions\/([0-9a-f-]{36})/i.exec(o.page)?.[1] : undefined;
  if (!o.ranked || !reqId || !o.candidates) return [];
  return o.candidates.flatMap((c) => {
    const candidateId = candidateFromPage(c.page);
    return candidateId
      ? [
          {
            requisitionId: reqId,
            candidateId,
            subjectKind: c.scoreSource === "pipeline" ? "pipeline_score" : "pool_rank",
            label: c.name,
          } as ChatReviewTarget,
        ]
      : [];
  });
}
