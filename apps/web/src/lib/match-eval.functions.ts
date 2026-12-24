/**
 * Match evaluation workbench (docs/match-evaluation-plan.md §7.3, phase 3):
 * evaluation runs per role, the review queue, the report, and the owner's
 * probe budget. Gated on the existing matching.shortlist capability
 * (decision 2) and the reviewer roles; every query is org-scoped in
 * src/server/match-eval/workbench.server.ts, and a client-supplied
 * requisition id passes assertRequisitionInOrg first.
 */
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

import { assertRole, requireOrg, requireOrgOwner, type AppRole } from "./auth.middleware";
import { requireCapability } from "./capabilities.server";

const REVIEWERS: AppRole[] = ["recruiter", "hr_head", "president_cbo"];
const reviewer = (c: { userId: string; orgId: string }) => assertRole(c.userId, c.orgId, REVIEWERS);
const RunId = z.object({ runId: z.string().uuid() });

/** Approved roles with their latest run and review counts. */
export const evalOverview = createServerFn({ method: "GET" })
  .middleware([requireOrg, requireCapability("matching.shortlist")])
  .handler(async ({ context }) => {
    await reviewer(context);
    const { overview, probeBudgetOf } = await import("../server/match-eval/workbench.server");
    return {
      roles: await overview(context.orgId),
      probeBudget: await probeBudgetOf(context.orgId),
    };
  });

/** Start an evaluation run for a role (or open the one already running). */
export const startEvalRun = createServerFn({ method: "POST" })
  .middleware([requireOrg, requireCapability("matching.shortlist")])
  .validator((d: unknown) =>
    z.object({ requisitionId: z.string().uuid(), probe: z.boolean() }).parse(d),
  )
  .handler(async ({ data, context }) => {
    await reviewer(context);
    const { assertRequisitionInOrg } = await import("../server/guards");
    await assertRequisitionInOrg(data.requisitionId, context.orgId);
    const { startRun } = await import("../server/match-eval/workbench.server");
    const out = await startRun(context, data.requisitionId, { probe: data.probe });
    if (!out.existing) {
      const { writeAudit } = await import("../server/audit");
      await writeAudit({
        actor: context.memberEmail,
        orgId: context.orgId,
        actorUserId: context.userId,
        action: "match_eval.run_started",
        entityType: "requisition",
        entityId: data.requisitionId,
        detail: { runId: out.runId, probe: data.probe },
      });
    }
    return out;
  });

/** My queue in a run, most useful first, with the run's measured agreement and stop rule. */
export const evalQueue = createServerFn({ method: "POST" })
  .middleware([requireOrg, requireCapability("matching.shortlist")])
  .validator((d: unknown) => RunId.parse(d))
  .handler(async ({ data, context }) => {
    await reviewer(context);
    const { runQueue } = await import("../server/match-eval/workbench.server");
    return runQueue(context, data.runId);
  });

export const completeEvalRun = createServerFn({ method: "POST" })
  .middleware([requireOrg, requireCapability("matching.shortlist")])
  .validator((d: unknown) => RunId.parse(d))
  .handler(async ({ data, context }) => {
    await reviewer(context);
    const { completeRun } = await import("../server/match-eval/workbench.server");
    return completeRun(context, data.runId);
  });

export const evalReport = createServerFn({ method: "POST" })
  .middleware([requireOrg, requireCapability("matching.shortlist")])
  .validator((d: unknown) => RunId.parse(d))
  .handler(async ({ data, context }) => {
    await reviewer(context);
    const { runReport } = await import("../server/match-eval/workbench.server");
    return runReport(context.orgId, data.runId);
  });

/** Owners set how many CVs never shown the probe may review per run (0 turns it off). */
export const setProbeBudget = createServerFn({ method: "POST" })
  .middleware([requireOrgOwner, requireCapability("matching.shortlist")])
  .validator((d: unknown) => z.object({ budget: z.number().int().min(0).max(100) }).parse(d))
  .handler(async ({ data, context }) => {
    const { db } = await import("../server/db");
    const { trainingSettings } = await import("@db/schema");
    const { probeBudgetOf } = await import("../server/match-eval/workbench.server");
    const before = await probeBudgetOf(context.orgId);
    await db
      .insert(trainingSettings)
      .values({ orgId: context.orgId, probeBudget: data.budget })
      .onConflictDoUpdate({
        target: trainingSettings.orgId,
        set: { probeBudget: data.budget, updatedAt: new Date() },
      });
    const { writeAudit } = await import("../server/audit");
    await writeAudit({
      actor: context.memberEmail,
      orgId: context.orgId,
      actorUserId: context.userId,
      action: "match_eval.probe_budget_changed",
      entityType: "organization",
      entityId: context.orgId,
      detail: { from: before, to: data.budget },
    });
    return { budget: data.budget };
  });

/* -------------------------------------------- phase 4: fixes and batches */

/** The HR head and CBO decide on fixes and review batches (owners too). */
const DECIDERS: AppRole[] = ["hr_head", "president_cbo"];
const decider = (c: { userId: string; orgId: string }) =>
  assertRole(c.userId, c.orgId, DECIDERS, "Only the HR head or the CBO can decide this.");

/** Fix proposals the reviews suggest (reviewers read them). */
export const listMatchFixes = createServerFn({ method: "GET" })
  .middleware([requireOrg, requireCapability("matching.shortlist")])
  .handler(async ({ context }) => {
    await reviewer(context);
    const { listProposals } = await import("../server/match-eval/fixes.server");
    return listProposals(context.orgId);
  });

export const decideMatchFix = createServerFn({ method: "POST" })
  .middleware([requireOrg, requireCapability("matching.shortlist")])
  .validator((d: unknown) =>
    z.object({ id: z.string().uuid(), decision: z.enum(["accept", "dismiss"]) }).parse(d),
  )
  .handler(async ({ data, context }) => {
    await decider(context);
    const { decideProposal } = await import("../server/match-eval/fixes.server");
    return decideProposal(context, data.id, data.decision);
  });

/** Review batches waiting for, or past, a decision. */
export const listReviewBatches = createServerFn({ method: "GET" })
  .middleware([requireOrg, requireCapability("matching.shortlist")])
  .handler(async ({ context }) => {
    await decider(context);
    const { listBatches } = await import("../server/match-eval/fixes.server");
    return listBatches(context.orgId);
  });

export const reviewBatchDetail = createServerFn({ method: "POST" })
  .middleware([requireOrg, requireCapability("matching.shortlist")])
  .validator((d: unknown) => z.object({ id: z.string().uuid() }).parse(d))
  .handler(async ({ data, context }) => {
    await decider(context);
    const { batchDetail } = await import("../server/match-eval/fixes.server");
    return batchDetail(context.orgId, data.id);
  });

export const excludeBatchAnswers = createServerFn({ method: "POST" })
  .middleware([requireOrg, requireCapability("matching.shortlist")])
  .validator((d: unknown) =>
    z
      .object({
        id: z.string().uuid(),
        answerIds: z.array(z.string().uuid()).max(500),
        excluded: z.boolean(),
      })
      .parse(d),
  )
  .handler(async ({ data, context }) => {
    await decider(context);
    const { setExcluded } = await import("../server/match-eval/fixes.server");
    return setExcluded(context, data.id, data.answerIds, data.excluded);
  });

/** Approve (copied to training only with consent on) or reject a batch; audited. */
export const decideReviewBatch = createServerFn({ method: "POST" })
  .middleware([requireOrg, requireCapability("matching.shortlist")])
  .validator((d: unknown) =>
    z.object({ id: z.string().uuid(), decision: z.enum(["approve", "reject"]) }).parse(d),
  )
  .handler(async ({ data, context }) => {
    await decider(context);
    const { decideBatch } = await import("../server/match-eval/fixes.server");
    return decideBatch(context, data.id, data.decision);
  });

/** Gather the answers waiting into a batch now, and refresh the proposals; audited. */
export const checkReviewsNow = createServerFn({ method: "POST" })
  .middleware([requireOrg, requireCapability("matching.shortlist")])
  .handler(async ({ context }) => {
    await decider(context);
    const { buildBatch, refreshProposals } = await import("../server/match-eval/fixes.server");
    const batch = await buildBatch(context.orgId);
    const proposals = await refreshProposals(context.orgId);
    const { writeAudit } = await import("../server/audit");
    await writeAudit({
      actor: context.memberEmail,
      orgId: context.orgId,
      actorUserId: context.userId,
      action: "match_review_batch.check_now",
      entityType: "match_review_batch",
      entityId: batch,
      detail: { proposals },
    });
    return { batch, proposals };
  });

/** Owners set how often answers are gathered for checking; audited. */
export const setReviewCadence = createServerFn({ method: "POST" })
  .middleware([requireOrgOwner, requireCapability("matching.shortlist")])
  .validator((d: unknown) =>
    z.object({ cadence: z.enum(["dynamic", "weekly", "fortnightly"]) }).parse(d),
  )
  .handler(async ({ data, context }) => {
    const { db } = await import("../server/db");
    const { trainingSettings } = await import("@db/schema");
    const { cadenceOf } = await import("../server/match-eval/fixes.server");
    const before = await cadenceOf(context.orgId);
    await db
      .insert(trainingSettings)
      .values({ orgId: context.orgId, reviewCheckCadence: data.cadence })
      .onConflictDoUpdate({
        target: trainingSettings.orgId,
        set: { reviewCheckCadence: data.cadence, updatedAt: new Date() },
      });
    const { writeAudit } = await import("../server/audit");
    await writeAudit({
      actor: context.memberEmail,
      orgId: context.orgId,
      actorUserId: context.userId,
      action: "match_eval.review_cadence_changed",
      entityType: "organization",
      entityId: context.orgId,
      detail: { from: before, to: data.cadence },
    });
    return { cadence: data.cadence };
  });

/* ----------------------------------------------- phase 5: trend for leaders */

/** Matching quality by month, outcomes and calibration status (HR head, CBO, owners). */
export const matchQualityTrend = createServerFn({ method: "GET" })
  .middleware([requireOrg, requireCapability("matching.shortlist")])
  .handler(async ({ context }) => {
    await decider(context);
    const { matchTrend } = await import("../server/match-eval/calibration.server");
    return matchTrend(context.orgId);
  });

/** Uphold or leave out an answer that contradicts the AI's cited CV line; audited. */
export const resolveBatchContradiction = createServerFn({ method: "POST" })
  .middleware([requireOrg, requireCapability("matching.shortlist")])
  .validator((d: unknown) =>
    z.object({ id: z.string().uuid(), answerId: z.string().uuid(), uphold: z.boolean() }).parse(d),
  )
  .handler(async ({ data, context }) => {
    await decider(context);
    const { resolveContradiction } = await import("../server/match-eval/fixes.server");
    return resolveContradiction(context, data.id, data.answerId, data.uphold);
  });

/** The regression set, reviewer weights (HR head, CBO, owners). */
export const matchEvalHealth = createServerFn({ method: "GET" })
  .middleware([requireOrg, requireCapability("matching.shortlist")])
  .handler(async ({ context }) => {
    await decider(context);
    const r = await import("../server/match-eval/reviewers.server");
    const { db } = await import("../server/db");
    const { users } = await import("@db/schema");
    const { inArray } = await import("drizzle-orm");
    const weights = await r.reviewerWeightList(context.orgId);
    const ids = weights.map((w) => w.userId);
    const emails = ids.length
      ? new Map(
          (
            await db
              .select({ id: users.id, email: users.email })
              .from(users)
              .where(inArray(users.id, ids))
          ).map((u) => [u.id, u.email]),
        )
      : new Map<string, string>();
    return {
      regression: await r.regressionHistory(context.orgId),
      reviewers: weights.map(({ userId, ...w }) => ({
        ...w,
        reviewer: emails.get(userId) ?? "A reviewer",
      })),
    };
  });
