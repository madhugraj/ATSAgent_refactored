/**
 * Match evaluation, phase 4 (docs/match-evaluation-plan.md §9–§10).
 *
 * Review batches: on the organisation's check cadence, new answers are
 * gathered into a batch with its genuineness checks; an HR head, CBO or owner
 * reads it, leaves out what looks wrong, and approves or rejects it. Only an
 * approved batch, and only with training consent on, is copied to
 * training_feedback (source "match_review"). Until then answers still count
 * in the product (confidence, the workbench, proposals).
 *
 * Fix proposals: weighted answers suggest glossary terms, requirement
 * rewording, weight changes (always locked here) and CV-reading issues. A
 * person accepts or dismisses each; only a glossary term changes anything, and
 * through the glossary's own path.
 *
 * Every query carries the organisation; the nightly sweep runs each
 * organisation inside withOrg.
 */
import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";

import {
  candidateClaims,
  matchFixProposals,
  matchReviewAnswers,
  matchReviewBatches,
  matchReviews,
  thesaurusLabels,
  trainingSettings,
  users,
} from "@db/schema";
import {
  batchDue,
  batchStats,
  proposeFixes,
  type BatchAnswer,
  type BatchStats,
  type CheckCadence,
  type ProposalAnswer,
} from "@/lib/match-fixes";
import { answerWords, questionLabel, type ReviewLayer } from "@/lib/match-review";
import { db } from "../db";
import { log } from "../log";

type Actor = { orgId: string; userId: string; memberEmail: string };
type AiValue = { value?: string; label?: string } | null;
/** What a proposal says, as the client reads it (plain values only). */
export type FixDetail = Record<
  string,
  | string
  | number
  | boolean
  | null
  | { dim: string; direction: string; share: number }[]
  | Record<string, number>
  | { passed: boolean; candidates: number; topN: number; moved: number; problems: string[] }
>;

export async function cadenceOf(orgId: string): Promise<CheckCadence> {
  const [row] = await db
    .select({ c: trainingSettings.reviewCheckCadence })
    .from(trainingSettings)
    .where(eq(trainingSettings.orgId, orgId))
    .limit(1);
  return row?.c ?? "weekly";
}

/* ----------------------------------------------------------------- batches */

/** The answer columns a batch's checks read. */
const batchAnswerCols = () => ({
  id: matchReviewAnswers.id,
  reviewId: matchReviewAnswers.reviewId,
  reviewer: matchReviews.reviewerUserId,
  candidateId: matchReviews.candidateId,
  requisitionId: matchReviews.requisitionId,
  subjectKind: matchReviews.subjectKind,
  layer: matchReviewAnswers.layer,
  key: matchReviewAnswers.itemKey,
  answer: matchReviewAnswers.answer,
  ai: matchReviewAnswers.aiValue,
  weight: matchReviewAnswers.weight,
  contradicts: matchReviewAnswers.contradicts,
  resolvedAt: matchReviewAnswers.contradictionResolvedAt,
  createdAt: matchReviewAnswers.createdAt,
});

/**
 * Recount a waiting batch after an admin upholds or leaves out an answer, so
 * its summary matches; answers flagged before stay flagged (the list does not
 * jump about while the admin reads it).
 */
async function refreshBatchStats(orgId: string, batchId: string) {
  const rows = await db
    .select(batchAnswerCols())
    .from(matchReviewAnswers)
    .innerJoin(
      matchReviews,
      and(eq(matchReviews.id, matchReviewAnswers.reviewId), eq(matchReviews.orgId, orgId)),
    )
    .where(and(eq(matchReviewAnswers.orgId, orgId), eq(matchReviewAnswers.batchId, batchId)))
    .limit(5000);
  const b = await loadBatch(orgId, batchId);
  const before = (b.stats as Partial<BatchStats>).flagged ?? [];
  const stats = batchStats(rows.map(toBatchAnswer));
  stats.flagged = [...new Set([...before, ...stats.flagged])];
  await db
    .update(matchReviewBatches)
    .set({ stats: stats as unknown as Record<string, unknown> })
    .where(and(eq(matchReviewBatches.id, batchId), eq(matchReviewBatches.orgId, orgId)));
}

/** Gather the answers not yet in a batch into a new one, with its checks. */
export async function buildBatch(orgId: string, now = new Date()): Promise<string | null> {
  const rows = await db
    .select(batchAnswerCols())
    .from(matchReviewAnswers)
    .innerJoin(
      matchReviews,
      and(eq(matchReviews.id, matchReviewAnswers.reviewId), eq(matchReviews.orgId, orgId)),
    )
    .where(and(eq(matchReviewAnswers.orgId, orgId), isNull(matchReviewAnswers.batchId)))
    .orderBy(asc(matchReviewAnswers.createdAt))
    .limit(5000);
  if (!rows.length) return null;
  const stats = batchStats(rows.map(toBatchAnswer));
  return db.transaction(async (tx) => {
    const [b] = await tx
      .insert(matchReviewBatches)
      .values({
        orgId,
        periodStart: rows[0]!.createdAt,
        periodEnd: now,
        answers: rows.length,
        stats: stats as unknown as Record<string, unknown>,
      })
      .returning({ id: matchReviewBatches.id });
    for (let i = 0; i < rows.length; i += 500)
      await tx
        .update(matchReviewAnswers)
        .set({ batchId: b!.id })
        .where(
          and(
            eq(matchReviewAnswers.orgId, orgId),
            isNull(matchReviewAnswers.batchId),
            inArray(
              matchReviewAnswers.id,
              rows.slice(i, i + 500).map((r) => r.id),
            ),
          ),
        );
    return b!.id;
  });
}

function toBatchAnswer(r: {
  id: string;
  reviewId: string;
  reviewer: string | null;
  candidateId: string;
  requisitionId: string;
  subjectKind: string;
  layer: string;
  key: string;
  answer: string;
  ai: unknown;
  weight: string;
  contradicts?: boolean;
  resolvedAt?: Date | null;
}): BatchAnswer {
  return {
    id: r.id,
    reviewId: r.reviewId,
    reviewer: r.reviewer,
    subject: `${r.requisitionId}|${r.candidateId}|${r.subjectKind}`,
    layer: r.layer as ReviewLayer,
    key: r.key,
    answer: r.answer,
    ai: (r.ai as AiValue)?.value ?? null,
    weight: Number(r.weight),
    contradicts: Boolean(r.contradicts && !r.resolvedAt),
  };
}

/** Is a batch due for this organisation (its cadence)? */
export async function isBatchDue(orgId: string, now = new Date()): Promise<boolean> {
  const [last] = await db
    .select({ at: matchReviewBatches.createdAt })
    .from(matchReviewBatches)
    .where(eq(matchReviewBatches.orgId, orgId))
    .orderBy(desc(matchReviewBatches.createdAt))
    .limit(1);
  const [un] = await db
    .select({
      n: sql<number>`count(*)::int`,
      first: sql<Date | null>`min(${matchReviewAnswers.createdAt})`,
    })
    .from(matchReviewAnswers)
    .where(and(eq(matchReviewAnswers.orgId, orgId), isNull(matchReviewAnswers.batchId)));
  return batchDue({
    cadence: await cadenceOf(orgId),
    lastBatchAt: last?.at ?? null,
    firstUnbatchedAt: un?.first ? new Date(un.first) : null,
    unbatched: un?.n ?? 0,
    now,
  });
}

export async function listBatches(orgId: string) {
  const rows = await db
    .select()
    .from(matchReviewBatches)
    .where(eq(matchReviewBatches.orgId, orgId))
    .orderBy(desc(matchReviewBatches.createdAt))
    .limit(30);
  const [un] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(matchReviewAnswers)
    .where(and(eq(matchReviewAnswers.orgId, orgId), isNull(matchReviewAnswers.batchId)));
  const [ts] = await db
    .select({ enabled: trainingSettings.enabled })
    .from(trainingSettings)
    .where(eq(trainingSettings.orgId, orgId))
    .limit(1);
  return {
    cadence: await cadenceOf(orgId),
    trainingOn: ts?.enabled ?? false,
    waiting: un?.n ?? 0,
    batches: rows.map((b) => ({
      id: b.id,
      status: b.status,
      answers: b.answers,
      released: b.released,
      periodStart: b.periodStart?.toISOString() ?? null,
      periodEnd: b.periodEnd.toISOString(),
      decidedAt: b.decidedAt?.toISOString() ?? null,
      stats: b.stats as unknown as BatchStats,
    })),
  };
}

async function loadBatch(orgId: string, id: string) {
  const [b] = await db
    .select()
    .from(matchReviewBatches)
    .where(and(eq(matchReviewBatches.id, id), eq(matchReviewBatches.orgId, orgId)))
    .limit(1);
  if (!b) throw new Error("That review batch does not exist.");
  return b;
}

/** What the admin reads: flagged answers and a random sample, in plain words. */
export async function batchDetail(orgId: string, id: string) {
  const b = await loadBatch(orgId, id);
  const stats = b.stats as unknown as BatchStats;
  const rows = await db
    .select({
      id: matchReviewAnswers.id,
      layer: matchReviewAnswers.layer,
      key: matchReviewAnswers.itemKey,
      answer: matchReviewAnswers.answer,
      ai: matchReviewAnswers.aiValue,
      weight: matchReviewAnswers.weight,
      excluded: matchReviewAnswers.excluded,
      reviewer: matchReviews.reviewerUserId,
      contradicts: matchReviewAnswers.contradicts,
      resolvedAt: matchReviewAnswers.contradictionResolvedAt,
    })
    .from(matchReviewAnswers)
    .innerJoin(
      matchReviews,
      and(eq(matchReviews.id, matchReviewAnswers.reviewId), eq(matchReviews.orgId, orgId)),
    )
    .where(and(eq(matchReviewAnswers.orgId, orgId), eq(matchReviewAnswers.batchId, id)));
  const reviewerIds = [...new Set(rows.map((r) => r.reviewer).filter((x): x is string => !!x))];
  const emails = reviewerIds.length
    ? new Map(
        (
          await db
            .select({ id: users.id, email: users.email })
            .from(users)
            .where(inArray(users.id, reviewerIds))
        ).map((u) => [u.id, u.email]),
      )
    : new Map<string, string>();
  // Contradictions of cited evidence wait for an admin, whatever the batch checks said.
  const open = (r: (typeof rows)[number]) => r.contradicts && !r.resolvedAt && !r.excluded;
  const flagged = new Set([...(stats.flagged ?? []), ...rows.filter(open).map((r) => r.id)]);
  const sample = [...rows]
    .filter((r) => !flagged.has(r.id))
    .sort(() => Math.random() - 0.5)
    .slice(0, 10);
  const view = (r: (typeof rows)[number]) => ({
    id: r.id,
    question: questionLabel(r.key, (r.ai as AiValue)?.label).slice(0, 200),
    aiSaid: (r.ai as AiValue)?.value ?? null,
    answer: answerWords(r.answer),
    weight: Number(r.weight),
    excluded: r.excluded,
    reviewer: r.reviewer ? (emails.get(r.reviewer) ?? "A reviewer") : "A former member",
    outlier: (stats.outliers ?? []).some((o) => o.reviewer === r.reviewer),
    contradicts: open(r),
  });
  return {
    id: b.id,
    status: b.status,
    answers: b.answers,
    released: b.released,
    stats: {
      ...stats,
      outliers: (stats.outliers ?? []).map((o) => ({
        ...o,
        reviewer: emails.get(o.reviewer) ?? "A reviewer",
      })),
    },
    flagged: rows.filter((r) => flagged.has(r.id)).map(view),
    sample: sample.map(view),
  };
}

/** Leave answers out of (or back in) a batch still waiting for a decision. */
export async function setExcluded(ctx: Actor, batchId: string, ids: string[], excluded: boolean) {
  const b = await loadBatch(ctx.orgId, batchId);
  if (b.status !== "ready") throw new Error("This batch has been decided already.");
  if (!ids.length) return { changed: 0 };
  const changed = await db
    .update(matchReviewAnswers)
    .set({ excluded })
    .where(
      and(
        eq(matchReviewAnswers.orgId, ctx.orgId),
        eq(matchReviewAnswers.batchId, batchId),
        inArray(matchReviewAnswers.id, ids),
      ),
    )
    .returning({ id: matchReviewAnswers.id });
  return { changed: changed.length };
}

/**
 * Approve or reject a batch. Approval copies the kept, counted answers to
 * training_feedback only when training consent is on; rejection copies none.
 */
export async function decideBatch(ctx: Actor, batchId: string, decision: "approve" | "reject") {
  const b = await loadBatch(ctx.orgId, batchId);
  if (b.status !== "ready") throw new Error("This batch has been decided already.");
  const [claimed] = await db
    .update(matchReviewBatches)
    .set({
      status: decision === "approve" ? "approved" : "rejected",
      decidedBy: ctx.userId,
      decidedAt: new Date(),
    })
    .where(
      and(
        eq(matchReviewBatches.id, batchId),
        eq(matchReviewBatches.orgId, ctx.orgId),
        eq(matchReviewBatches.status, "ready"),
      ),
    )
    .returning({ id: matchReviewBatches.id });
  if (!claimed) throw new Error("This batch has been decided already.");
  let released = 0;
  const { captureEnabled } = await import("../training/capture.server");
  const consent = decision === "approve" && (await captureEnabled(ctx.orgId));
  if (consent) released = await release(ctx.orgId, batchId);
  // Approved corrections join the organisation's regression set (consent or not:
  // it is the organisation's own check, never training data).
  let cases = 0;
  if (decision === "approve") {
    const { addCasesFromBatch } = await import("./reviewers.server");
    cases = await addCasesFromBatch(ctx.orgId, batchId);
  }
  if (released)
    await db
      .update(matchReviewBatches)
      .set({ released })
      .where(and(eq(matchReviewBatches.id, batchId), eq(matchReviewBatches.orgId, ctx.orgId)));
  const { writeAudit } = await import("../audit");
  await writeAudit({
    actor: ctx.memberEmail,
    orgId: ctx.orgId,
    actorUserId: ctx.userId,
    action: `match_review_batch.${decision}`,
    entityType: "match_review_batch",
    entityId: batchId,
    detail: { answers: b.answers, released, trainingConsent: consent, regressionCases: cases },
  });
  return { released, trainingConsent: consent };
}

async function release(orgId: string, batchId: string): Promise<number> {
  const rows = await db
    .select({
      id: matchReviewAnswers.id,
      answer: matchReviewAnswers.answer,
      ai: matchReviewAnswers.aiValue,
      corrected: matchReviewAnswers.correctedValue,
      weight: matchReviewAnswers.weight,
      reasonCode: matchReviewAnswers.reasonCode,
      layer: matchReviewAnswers.layer,
      key: matchReviewAnswers.itemKey,
      createdAt: matchReviewAnswers.createdAt,
      candidateId: matchReviews.candidateId,
      requisitionId: matchReviews.requisitionId,
      subjectKind: matchReviews.subjectKind,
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
        eq(matchReviewAnswers.batchId, batchId),
        eq(matchReviewAnswers.excluded, false),
        isNull(matchReviewAnswers.releasedAt),
        sql`${matchReviewAnswers.weight} > 0`,
      ),
    );
  const { captureFeedback, latestInferenceFor } = await import("../training/capture.server");
  const { reviewerWeightsOf } = await import("./reviewers.server");
  const rw = await reviewerWeightsOf(orgId);
  let n = 0;
  for (const r of rows) {
    try {
      const inferenceId = await latestInferenceFor({
        orgId,
        features: [r.subjectKind === "pipeline_score" ? "candidate_score" : "profile_match"],
        candidateId: r.candidateId,
        requisitionId: r.requisitionId,
        before: r.createdAt,
      });
      await captureFeedback({
        orgId,
        source: "match_review",
        label: r.answer,
        rating: Math.round(Number(r.weight) * (r.reviewer ? (rw.get(r.reviewer) ?? 1) : 1) * 100),
        reason: [r.layer, r.key, r.reasonCode].filter(Boolean).join(" · "),
        original: r.ai ?? null,
        corrected: r.corrected ?? null,
        inferenceId,
        requisitionId: r.requisitionId,
        candidateId: r.candidateId,
        actorUserId: r.reviewer,
      });
      await db
        .update(matchReviewAnswers)
        .set({ releasedAt: new Date() })
        .where(and(eq(matchReviewAnswers.id, r.id), eq(matchReviewAnswers.orgId, orgId)));
      n++;
    } catch (e) {
      log.warn("match_review.release_failed", { org_id: orgId, error: e as Error });
    }
  }
  return n;
}

/* --------------------------------------------------------------- proposals */

/** Re-derive the organisation's fix proposals from its live, weighted answers. */
export async function refreshProposals(orgId: string): Promise<number> {
  const rows = await db
    .select({
      requisitionId: matchReviews.requisitionId,
      reviewId: matchReviewAnswers.reviewId,
      layer: matchReviewAnswers.layer,
      key: matchReviewAnswers.itemKey,
      answer: matchReviewAnswers.answer,
      ai: matchReviewAnswers.aiValue,
      weight: matchReviewAnswers.weight,
      cited: candidateClaims.rawValue,
      reasonCode: matchReviewAnswers.reasonCode,
      reviewer: matchReviews.reviewerUserId,
    })
    .from(matchReviewAnswers)
    .innerJoin(
      matchReviews,
      and(eq(matchReviews.id, matchReviewAnswers.reviewId), eq(matchReviews.orgId, orgId)),
    )
    .leftJoin(
      candidateClaims,
      and(
        eq(candidateClaims.id, matchReviewAnswers.citedClaimId),
        eq(candidateClaims.orgId, orgId),
      ),
    )
    .where(
      and(
        eq(matchReviewAnswers.orgId, orgId),
        isNull(matchReviews.staleAt),
        eq(matchReviewAnswers.excluded, false),
      ),
    )
    .limit(20000);
  const { reviewerWeightsOf } = await import("./reviewers.server");
  const rw = await reviewerWeightsOf(orgId);
  const proposals = proposeFixes(
    rows.map((r): ProposalAnswer => ({
      requisitionId: r.requisitionId,
      reviewId: r.reviewId,
      layer: r.layer as ReviewLayer,
      key: r.key,
      answer: r.answer,
      ai: (r.ai as AiValue)?.value ?? null,
      aiLabel: (r.ai as AiValue)?.label ?? null,
      // An answer counts as much as its reviewer's agreement record allows.
      weight: Number(r.weight) * (r.reviewer ? (rw.get(r.reviewer) ?? 1) : 1),
      cited: r.cited,
      reasonCode: r.reasonCode,
    })),
  );
  // A weight proposal with enough answers opens only if the adverse-impact check passes.
  const { weightProposalCheck } = await import("./fairness.server");
  for (const p of proposals) {
    if (p.kind !== "weight_change" || !p.detail["needsFairness"] || !p.requisitionId) continue;
    const lean = p.detail["lean"] as { dim: string; direction: string }[];
    const check = await weightProposalCheck(orgId, p.requisitionId, lean);
    if (!check?.proposed || !check.fairness) {
      p.detail["lockedBecause"] =
        "The leaning is on custom or zero-weight parts only, so there is no change to propose.";
      continue;
    }
    p.detail["current"] = check.current;
    p.detail["proposed"] = check.proposed;
    p.detail["fairness"] = {
      passed: check.fairness.passed,
      candidates: check.fairness.candidates,
      topN: check.fairness.topN,
      moved: check.fairness.moved,
      problems: check.fairness.problems,
    };
    if (check.fairness.passed) {
      p.status = "open";
      delete p.detail["lockedBecause"];
    } else p.detail["lockedBecause"] = check.fairness.problems.join(" ");
  }
  for (const p of proposals)
    await db
      .insert(matchFixProposals)
      .values({
        orgId,
        requisitionId: p.requisitionId,
        kind: p.kind,
        status: p.status,
        dedupeKey: p.dedupeKey.slice(0, 500),
        title: p.title.slice(0, 300),
        detail: p.detail,
        evidence: p.evidence,
      })
      .onConflictDoUpdate({
        target: [matchFixProposals.orgId, matchFixProposals.kind, matchFixProposals.dedupeKey],
        // A decided proposal keeps its decision; an open or locked one is refreshed.
        set: {
          title: sql`case when ${matchFixProposals.status} in ('accepted','dismissed') then ${matchFixProposals.title} else excluded.title end`,
          detail: sql`case when ${matchFixProposals.status} in ('accepted','dismissed') then ${matchFixProposals.detail} else excluded.detail end`,
          evidence: sql`excluded.evidence`,
          status: sql`case when ${matchFixProposals.status} in ('accepted','dismissed') then ${matchFixProposals.status} else excluded.status end`,
          updatedAt: new Date(),
        },
      });
  return proposals.length;
}

export async function listProposals(orgId: string) {
  const rows = await db
    .select()
    .from(matchFixProposals)
    .where(eq(matchFixProposals.orgId, orgId))
    .orderBy(desc(matchFixProposals.updatedAt))
    .limit(100);
  return rows.map((p) => ({
    id: p.id,
    kind: p.kind,
    status: p.status,
    title: p.title,
    requisitionId: p.requisitionId,
    detail: p.detail as FixDetail,
    evidence: p.evidence as Record<string, number>,
    decidedAt: p.decidedAt?.toISOString() ?? null,
  }));
}

/**
 * Accept or dismiss a proposal. Accepting a glossary term adds it to the
 * organisation's glossary as approved (the person accepting is the decider);
 * the other kinds record the decision for the people who act on it.
 */
export async function decideProposal(ctx: Actor, id: string, decision: "accept" | "dismiss") {
  const [p] = await db
    .select()
    .from(matchFixProposals)
    .where(and(eq(matchFixProposals.id, id), eq(matchFixProposals.orgId, ctx.orgId)))
    .limit(1);
  if (!p) throw new Error("That proposal does not exist.");
  if (p.status === "accepted" || p.status === "dismissed")
    throw new Error("This proposal has been decided already.");
  if (decision === "accept" && p.status === "locked")
    throw new Error(String(p.detail["lockedBecause"] ?? "This proposal is locked."));
  if (decision === "accept" && p.kind === "glossary_term") {
    const label = String(p.detail["label"] ?? "");
    const term = String(p.detail["term"] ?? "");
    await addGlossaryTerm(ctx, label, term);
  }
  if (decision === "accept" && p.kind === "weight_change") await applyWeights(ctx, p);
  if (decision === "accept" && p.kind === "requirement_rule") await applyRequirementRule(ctx, p);
  if (decision === "accept" && p.kind === "parse_issue") await applyParseFix(ctx, p);
  await db
    .update(matchFixProposals)
    .set({
      status: decision === "accept" ? "accepted" : "dismissed",
      decidedBy: ctx.userId,
      decidedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(and(eq(matchFixProposals.id, id), eq(matchFixProposals.orgId, ctx.orgId)));
  const { writeAudit } = await import("../audit");
  await writeAudit({
    actor: ctx.memberEmail,
    orgId: ctx.orgId,
    actorUserId: ctx.userId,
    action: `match_fix.${decision}`,
    entityType: "match_fix_proposal",
    entityId: id,
    detail: { kind: p.kind, title: p.title },
  });
  return { ok: true };
}

/** The glossary's own path (as addGlossaryFormFn): approved labels on a concept. */
async function addGlossaryTerm(ctx: Actor, label: string, term: string) {
  if (label.length < 2 || term.length < 2) throw new Error("That term can't be added.");
  const t = await import("../thesaurus/thesaurus.server");
  const { normTerm } = await import("@/lib/term-norm");
  const conceptId =
    (await t.platformConceptByName(label)) ?? (await t.upsertConcept(ctx.orgId, label));
  await t.addLabels(ctx.orgId, conceptId, [
    { text: label, type: "preferred", source: "person", trust: "approved" },
    {
      text: term,
      type: t.isAbbreviation(term) ? "abbreviation" : "synonym",
      lang: "en",
      source: "person",
      trust: "approved",
    },
  ]);
  await db
    .update(thesaurusLabels)
    .set({ trust: "approved", decidedBy: ctx.userId, decidedAt: new Date() })
    .where(
      and(
        eq(thesaurusLabels.orgId, ctx.orgId),
        eq(thesaurusLabels.conceptId, conceptId),
        inArray(thesaurusLabels.textNorm, [normTerm(label), normTerm(term)]),
      ),
    );
}

/* ------------------------------------------------------------------- sweep */

/** One organisation's nightly check: a batch when due, then fresh proposals. */
export async function sweepOrg(orgId: string, now = new Date()) {
  let batch: string | null = null;
  if (await isBatchDue(orgId, now)) batch = await buildBatch(orgId, now);
  const r = await import("./reviewers.server");
  const reviewers = await r.fitReviewerWeights(orgId);
  const proposals = await refreshProposals(orgId);
  const backfilled = await r.backfillAnswerConfidence(orgId);
  const { fitCalibration } = await import("./calibration.server");
  const calibrated = await fitCalibration(orgId);
  const regression = await r.runRegression(orgId);
  return { batch, proposals, reviewers, backfilled, calibrated, regression };
}

/** Organisations with any review — read in the cron route's system scope. */
export async function orgsWithReviews(): Promise<string[]> {
  const rows = await db.selectDistinct({ orgId: matchReviews.orgId }).from(matchReviews);
  return rows.map((r) => r.orgId);
}

/**
 * Accept a weight proposal: the adverse-impact check runs again on today's
 * candidates, and the weights change through the requisition's own audited
 * path (HR head or CBO for an approved role).
 */
async function applyWeights(
  ctx: Actor,
  p: { requisitionId: string | null; detail: Record<string, unknown> },
) {
  if (!p.requisitionId) throw new Error("This proposal has no role.");
  const lean = p.detail["lean"] as { dim: string; direction: string }[];
  const { weightProposalCheck } = await import("./fairness.server");
  const check = await weightProposalCheck(ctx.orgId, p.requisitionId, lean);
  if (!check?.proposed || !check.fairness?.passed)
    throw new Error(
      check?.fairness?.problems.join(" ") ||
        "The adverse-impact check no longer passes, so the weights stay as they are.",
    );
  const { saveRequisitionWeightsCore } = await import("@/lib/requisitions.server");
  await saveRequisitionWeightsCore(ctx, p.requisitionId, check.proposed, check.custom);
}

/**
 * Accept a requirement rule: it is stored on the role, the pool ranking holds
 * it for that requirement from the next run, and a re-rank is queued (the
 * changed rule re-judges the role's results through the usual spend-capped run).
 */
async function applyRequirementRule(
  ctx: Actor,
  p: { requisitionId: string | null; detail: Record<string, unknown> },
) {
  if (!p.requisitionId) throw new Error("This proposal has no role.");
  const key = String(p.detail["key"] ?? "").replace(/^req:/, "");
  const raw = p.detail["rule"];
  const rule = raw === "strict" || raw === "lenient" ? raw : null;
  if (!key || !rule)
    throw new Error(
      "This proposal was made before rules could be applied; dismiss it and let the next check suggest it again.",
    );
  const { requisitions } = await import("@db/schema");
  const [rq] = await db
    .select({ rules: requisitions.requirementRules, status: requisitions.status })
    .from(requisitions)
    .where(and(eq(requisitions.id, p.requisitionId), eq(requisitions.orgId, ctx.orgId)))
    .limit(1);
  if (!rq) throw new Error("Requisition not found.");
  const rules: NonNullable<typeof rq.rules> = [
    ...(rq.rules ?? []).filter((r) => r.key !== key),
    {
      key,
      requirement: String(p.detail["requirement"] ?? "").slice(0, 300),
      rule,
      by: ctx.userId,
      at: new Date().toISOString(),
    },
  ];
  await db
    .update(requisitions)
    .set({ requirementRules: rules })
    .where(and(eq(requisitions.id, p.requisitionId), eq(requisitions.orgId, ctx.orgId)));
  if (rq.status === "approved") {
    const { requestRequisitionMatch } = await import("../candidates/profile-match.server");
    await requestRequisitionMatch(ctx.orgId, p.requisitionId).catch((e) =>
      log.warn("match_fix.rerank_failed", { org_id: ctx.orgId, error: e as Error }),
    );
  }
}

const YEARS = /^\d{1,2}(\.\d)?$/;

/**
 * Accept a CV-reading fix: for that field, each reviewer's own correction is
 * written to the candidate when the record still holds the value the reviewer
 * saw (a later edit is never overwritten), each change audited; the field is
 * then watched, so results relying on it show as less sure until reviewed.
 * Only the scalar fields (years of experience, location) can be corrected.
 */
async function applyParseFix(ctx: Actor, p: { detail: Record<string, unknown> }) {
  const field = String(p.detail["field"] ?? "");
  if (field !== "experience_years" && field !== "location") return;
  const { candidates } = await import("@db/schema");
  const rows = await db
    .select({
      candidateId: matchReviewAnswers.candidateId,
      ai: matchReviewAnswers.aiValue,
      corrected: matchReviewAnswers.correctedValue,
      createdAt: matchReviewAnswers.createdAt,
    })
    .from(matchReviewAnswers)
    .where(
      and(
        eq(matchReviewAnswers.orgId, ctx.orgId),
        eq(matchReviewAnswers.layer, "parse"),
        eq(matchReviewAnswers.itemKey, field),
        eq(matchReviewAnswers.answer, "wrong"),
        eq(matchReviewAnswers.excluded, false),
        sql`${matchReviewAnswers.weight} > 0`,
        sql`${matchReviewAnswers.correctedValue} is not null`,
      ),
    )
    .orderBy(desc(matchReviewAnswers.createdAt))
    .limit(500);
  const latest = new Map<string, (typeof rows)[number]>();
  for (const r of rows) if (!latest.has(r.candidateId)) latest.set(r.candidateId, r);
  const { writeAudit } = await import("../audit");
  for (const [candidateId, r] of latest) {
    const to = String((r.corrected as { value?: string } | null)?.value ?? "").trim();
    const saw = (r.ai as AiValue)?.value ?? null;
    if (!to || (field === "experience_years" && (!YEARS.test(to) || Number(to) > 60))) continue;
    const [c] = await db
      .select({ years: candidates.experienceYears, location: candidates.location })
      .from(candidates)
      .where(and(eq(candidates.id, candidateId), eq(candidates.orgId, ctx.orgId)))
      .limit(1);
    if (!c) continue;
    const now = field === "experience_years" ? String(Number(c.years)) : (c.location ?? "");
    const sawNorm = field === "experience_years" ? String(Number(saw)) : (saw ?? "");
    if (now !== sawNorm || now === to) continue;
    await db
      .update(candidates)
      .set(field === "experience_years" ? { experienceYears: to } : { location: to.slice(0, 200) })
      .where(and(eq(candidates.id, candidateId), eq(candidates.orgId, ctx.orgId)));
    await writeAudit({
      actor: ctx.memberEmail,
      orgId: ctx.orgId,
      actorUserId: ctx.userId,
      action: "candidate.field_corrected",
      entityType: "candidate",
      entityId: candidateId,
      detail: { field, from: now, to, source: "match_review" },
    });
  }
}

/**
 * For the watched fields, each candidate's latest counted reviewer answer and
 * the value the record holds now (scalar fields only), so a field a reviewer
 * has settled for that candidate is no longer flagged.
 */
export async function parseFieldChecks(
  orgId: string,
  candidateIds: string[],
  fields: string[],
): Promise<Map<string, import("@/lib/match-confidence").FieldCheck>> {
  const out = new Map<string, import("@/lib/match-confidence").FieldCheck>();
  if (!candidateIds.length || !fields.length) return out;
  const rows = await db
    .select({
      candidateId: matchReviews.candidateId,
      field: matchReviewAnswers.itemKey,
      answer: matchReviewAnswers.answer,
      corrected: matchReviewAnswers.correctedValue,
    })
    .from(matchReviewAnswers)
    .innerJoin(
      matchReviews,
      and(eq(matchReviews.id, matchReviewAnswers.reviewId), eq(matchReviews.orgId, orgId)),
    )
    .where(
      and(
        eq(matchReviewAnswers.orgId, orgId),
        eq(matchReviewAnswers.layer, "parse"),
        inArray(matchReviewAnswers.itemKey, fields),
        inArray(matchReviews.candidateId, candidateIds),
        eq(matchReviewAnswers.excluded, false),
        sql`${matchReviewAnswers.weight} > 0`,
      ),
    )
    .orderBy(desc(matchReviewAnswers.createdAt));
  if (!rows.length) return out;
  const { candidates } = await import("@db/schema");
  const now = new Map(
    (
      await db
        .select({
          id: candidates.id,
          years: candidates.experienceYears,
          location: candidates.location,
        })
        .from(candidates)
        .where(and(eq(candidates.orgId, orgId), inArray(candidates.id, candidateIds)))
    ).map((c) => [c.id, c]),
  );
  for (const r of rows) {
    const k = `${r.candidateId}|${r.field}`;
    if (out.has(k)) continue;
    const c = now.get(r.candidateId);
    const current =
      r.field === "location"
        ? (c?.location ?? null)
        : r.field === "experience_years" && c?.years != null
          ? String(Number(c.years))
          : null;
    const corrected = (r.corrected as { value?: string } | null)?.value ?? null;
    out.set(k, {
      answer: r.answer,
      corrected:
        r.field === "experience_years" && corrected ? String(Number(corrected)) : corrected,
      current,
    });
  }
  return out;
}

/** CV fields an accepted CV-reading fix watches (shown as less sure). */
export async function watchedParseFields(orgId: string): Promise<string[]> {
  const rows = await db
    .select({ detail: matchFixProposals.detail })
    .from(matchFixProposals)
    .where(
      and(
        eq(matchFixProposals.orgId, orgId),
        eq(matchFixProposals.kind, "parse_issue"),
        eq(matchFixProposals.status, "accepted"),
      ),
    );
  return rows.map((r) => String(r.detail["field"] ?? "")).filter(Boolean);
}

/**
 * An answer that contradicts the AI's cited CV line: uphold it (it counts,
 * half if the review was rushed) or leave it out. Only while its batch waits.
 */
export async function resolveContradiction(
  ctx: Actor,
  batchId: string,
  answerId: string,
  uphold: boolean,
) {
  const b = await loadBatch(ctx.orgId, batchId);
  if (b.status !== "ready") throw new Error("This batch has been decided already.");
  const [a] = await db
    .select({
      contradicts: matchReviewAnswers.contradicts,
      durationMs: matchReviews.durationMs,
    })
    .from(matchReviewAnswers)
    .innerJoin(
      matchReviews,
      and(eq(matchReviews.id, matchReviewAnswers.reviewId), eq(matchReviews.orgId, ctx.orgId)),
    )
    .where(
      and(
        eq(matchReviewAnswers.id, answerId),
        eq(matchReviewAnswers.orgId, ctx.orgId),
        eq(matchReviewAnswers.batchId, batchId),
      ),
    )
    .limit(1);
  if (!a?.contradicts) throw new Error("That answer is not waiting for a decision.");
  const { LOW_EFFORT_MS } = await import("@/lib/match-review");
  await db
    .update(matchReviewAnswers)
    .set(
      uphold
        ? {
            weight: a.durationMs !== null && a.durationMs < LOW_EFFORT_MS ? "0.50" : "1.00",
            contradictionResolvedAt: new Date(),
          }
        : { excluded: true, contradictionResolvedAt: new Date() },
    )
    .where(and(eq(matchReviewAnswers.id, answerId), eq(matchReviewAnswers.orgId, ctx.orgId)));
  await refreshBatchStats(ctx.orgId, batchId);
  const { writeAudit } = await import("../audit");
  await writeAudit({
    actor: ctx.memberEmail,
    orgId: ctx.orgId,
    actorUserId: ctx.userId,
    action: uphold ? "match_review.contradiction_upheld" : "match_review.contradiction_left_out",
    entityType: "match_review_answer",
    entityId: answerId,
    detail: { batchId },
  });
  return { ok: true };
}
