/**
 * Application pipeline cores shared by the server functions (people) and the
 * Phase 2 agent tools: stage moves through the one sanctioned transition
 * check, attaching talent-pool candidates, and candidate notes. Every core
 * predicates on the organisation and applies the same role rules as the UI.
 */
<<<<<<< refactor
import { sourceLabel } from "@ats/std/shared";
||||||| 60c03b7
import { sourceLabel } from "./job-channels";
=======
import { sourceLabel } from "./job-channels";
import { CLOSE_WITH_ROLE, ROLE_CLOSED_REASON } from "./one-pipeline.server";
>>>>>>> live 0d8455a
import { and, desc, eq, inArray, sql } from "drizzle-orm";

import { db } from "@ats/db/server";
import {
  offers,
  applications,
  candidateNotes,
  candidates,
  requisitions,
  screeningCalls,
} from "@ats/db/server";
import { assertRole } from "@ats/auth/server";
import { canMove, REASON_REQUIRED, STAGE_LABEL, type Stage } from "../shared/lifecycle";
import type { LifecycleActor } from "@ats/auth/server";

/** Offer and hiring stages are HR-controlled — not every org member may act. */
export const HR_CONTROLLED_TARGETS = new Set<string>([
  "offer_pending",
  "offer_released",
  "offer_accepted",
  "offer",
  "hired",
  "joined",
]);

const actorLabel = (a: LifecycleActor) => (a.via ? `${a.memberEmail} (via agent)` : a.memberEmail);

/**
 * The AI caller's principal (autoscore/matching cores): no member session —
 * `userId` is deliberately null and is never persisted (assertRole and the
 * journal's user attribution are skipped on this path — stage-writers §3).
 */
export type AiMoveActor = { orgId: string; userId: null; memberEmail: string };

export async function moveStageCore(
  actor: LifecycleActor | AiMoveActor,
  input: {
    applicationId: string;
    toStage: Stage;
    reason?: string | null;
    note?: string | null;
    /** Why the move happened when it must stay candidate-silent (plan §5 order 1). */
    cause?: "interview_scheduled" | "offer";
    /** "ai" journals actor "ai", rides into outcome capture as by: "ai", and never reaches assertRole (§3). */
    source?: "ai";
    /** An agent tool moved them (on a hiring-desk role this starts nothing on its own). */
    byAgent?: boolean;
  },
): Promise<{ from: Stage; to: Stage; unchanged: boolean }> {
  const [app] = await db
    .select({ id: applications.id, stage: applications.stage })
    .from(applications)
    .where(and(eq(applications.id, input.applicationId), eq(applications.orgId, actor.orgId)))
    .limit(1);
  if (!app) throw new Error("Application not found");
  const from = app.stage as Stage;
  if (from === input.toStage) return { from, to: input.toStage, unchanged: true };
  if (!canMove(from, input.toStage)) {
    throw new Error(
      `${STAGE_LABEL[from]} → ${STAGE_LABEL[input.toStage]} is not an allowed transition. Park the candidate on hold or in the reserve pool first.`,
    );
  }
  if (REASON_REQUIRED.includes(input.toStage) && !input.reason?.trim()) {
    throw new Error(`A reason is required to move a candidate to ${STAGE_LABEL[input.toStage]}.`);
  }
  // Into an interview round while their screening call is still arranged (a
  // callback they asked for, a retry, a call under way): refused, saying where
  // it stands — the call would otherwise still ring after the move.
  if (INTERVIEW_STAGES.includes(input.toStage) && PRE_INTERVIEW.includes(from)) {
    const waiting = await openScreeningCall(actor.orgId, app.id);
    if (waiting) throw new Error(waiting);
  }
  // Into an interview round with no screening on record: allowed, but only with
  // a written reason — it is recorded as "Screening skipped".
  let skipNote: string | null = null;
  if (
    INTERVIEW_STAGES.includes(input.toStage) &&
    PRE_INTERVIEW.includes(from) &&
    !(await screeningOnRecord(actor.orgId, app.id))
  ) {
    const why = (input.note?.trim() || input.reason?.trim() || "").trim();
    if (!why)
      throw new Error(
        "No screening is on record for this candidate (no screening call, assessment or AI screen). To move them into an interview anyway, write why in the note — it is recorded as “Screening skipped”.",
      );
    skipNote = `Screening skipped: ${why}`;
  }
  // The AI path (autoscore/matching cores) never reaches assertRole — the
  // calling code is server-side and the org's own AI settings gate it (§3).
  if (input.source !== "ai" && HR_CONTROLLED_TARGETS.has(input.toStage)) {
    if (!("userId" in actor) || actor.userId === null) {
      throw new Error("A member move into an offer or hiring stage requires a member session.");
    }
    await assertRole(
      actor.userId,
      actor.orgId,
      ["hr_head", "president_cbo"],
      "Only the HR head or an owner can move a candidate into an offer or hiring stage.",
    );
  }
  await db
    .update(applications)
    .set({
      stage: input.toStage,
      stageReason: input.reason?.trim() || null,
      stageNote: input.note?.trim() || null,
      lastActivityAt: new Date(),
    })
    .where(eq(applications.id, app.id));
  const { recordStageTransition } = await import("./stage-events.server");
  const ai = input.source === "ai";
  await recordStageTransition({
    orgId: actor.orgId,
    applicationId: app.id,
    fromStage: from,
    toStage: input.toStage,
    actor: ai ? "ai" : actorLabel(actor as LifecycleActor),
    source: ai ? "ai" : undefined,
    reason: skipNote ?? (input.reason?.trim() || null),
    note: input.note?.trim() || null,
    cause: input.cause ?? null,
    ...(input.byAgent ? { byAgent: true } : {}),
  });
  return { from, to: input.toStage, unchanged: false };
}

/**
 * The bulk twin of moveStageCore (lifecycle.functions.ts's moveStages):
 * partial success by design — a mixed batch moves the rows whose transition
 * is allowed and reports the rest as blocked instead of aborting (§7). One
 * batched journal write for the whole batch; the email pass keys on the
 * batch's own stage_events ids. Step-up on bulk reject stays in the
 * server-fn layer; same-stage rows are no-ops, like moveStageCore.
 */
export async function moveStagesCore(
  actor: LifecycleActor,
  input: { applicationIds: string[]; toStage: Stage; reason?: string | null; note?: string | null },
): Promise<{ moved: number; blocked: number }> {
  const unique = [...new Set(input.applicationIds)];
  if (!unique.length) return { moved: 0, blocked: 0 };

  // A bulk move is never weaker than a single one (phase-5 review P1): the
  // role gate and the reason rule run for the whole batch up front (one throw
  // covers the batch), and the screening guards apply per row — a row whose
  // move is refused is counted as blocked, never silently skipped.
  if (HR_CONTROLLED_TARGETS.has(input.toStage)) {
    await assertRole(
      actor.userId,
      actor.orgId,
      ["hr_head", "president_cbo"],
      "Only the HR head or an owner can move candidates into an offer or hiring stage.",
    );
  }
  if (REASON_REQUIRED.includes(input.toStage) && !input.reason?.trim()) {
    throw new Error(`A reason is required to move candidates to ${STAGE_LABEL[input.toStage]}.`);
  }

  const rows = await db
    .select({ id: applications.id, stage: applications.stage })
    .from(applications)
    .where(and(inArray(applications.id, unique), eq(applications.orgId, actor.orgId)));

  const movedIds: string[] = [];
  const journals: {
    orgId: string;
    applicationId: string;
    fromStage: Stage;
    toStage: Stage;
    actor: string;
    reason: string | null;
    note: string | null;
  }[] = [];
  let blocked = 0;

  for (const row of rows) {
    const from = row.stage as Stage;
    if (from === input.toStage) continue; // same stage: a no-op, like the core
    if (!canMove(from, input.toStage)) {
      blocked++;
      continue;
    }
    // Into an interview round with the screening call still arranged or no
    // screening on record: refused per row (the note carries the skip reason
    // batch-wide, mirroring moveStageCore's skipNote).
    let skipNote: string | null = null;
    if (INTERVIEW_STAGES.includes(input.toStage) && PRE_INTERVIEW.includes(from)) {
      if (await openScreeningCall(actor.orgId, row.id)) {
        blocked++;
        continue;
      }
      if (!(await screeningOnRecord(actor.orgId, row.id))) {
        const why = (input.note?.trim() || input.reason?.trim() || "").trim();
        if (!why) {
          blocked++;
          continue;
        }
        skipNote = `Screening skipped: ${why}`;
      }
    }
    movedIds.push(row.id);
    journals.push({
      orgId: actor.orgId,
      applicationId: row.id,
      fromStage: from,
      toStage: input.toStage,
      actor: actorLabel(actor),
      reason: skipNote ?? (input.reason?.trim() || null),
      note: input.note?.trim() || null,
    });
  }

  if (movedIds.length) {
    await db
      .update(applications)
      .set({
        stage: input.toStage,
        stageReason: input.reason?.trim() || null,
        stageNote: input.note?.trim() || null,
        lastActivityAt: new Date(),
      })
      .where(inArray(applications.id, movedIds));
    const { recordStageTransitions } = await import("./stage-events.server");
    await recordStageTransitions(journals);
  }
  return { moved: movedIds.length, blocked };
}

/**
 * A stage the offer workflow sets as a consequence of an offer action
 * (raising, releasing, accepting). The offer action already checked the
 * actor's role and the offer transition, so no funnel check runs here, but
 * the move is recorded like any other: stage_events row, outcome capture and
 * stale agent request cleanup.
 */
export async function recordOfferStageCore(
  actor: LifecycleActor | null,
  input: {
    applicationId: string;
    toStage: "offer_pending" | "offer_released" | "offer_accepted" | "offer_declined";
    /** The candidate's decline reason (candidate variant) — recorded on the application and the trail. */
    reason?: string | null;
  },
): Promise<{ from: Stage; to: Stage; unchanged: boolean } | null> {
  // The candidate variant (§6): no actor at all — the org comes from the
  // offer row, not from a member session, and only the candidate's OWN
  // decisions may be recorded this way (accept/decline). A null actor can
  // never raise or release an offer (phase-5 review P2).
  if (!actor && !["offer_accepted", "offer_declined"].includes(input.toStage)) {
    throw new Error("Only the candidate's own decisions are recorded without a member session.");
  }
  let orgId: string | null = actor?.orgId ?? null;
  let app: { id: string; stage: Stage } | undefined;
  if (actor) {
    [app] = await db
      .select({ id: applications.id, stage: applications.stage })
      .from(applications)
      .where(and(eq(applications.id, input.applicationId), eq(applications.orgId, actor.orgId)))
      .limit(1);
  } else {
    const [offerRow] = await db
      .select({ orgId: offers.orgId })
      .from(offers)
      .where(eq(offers.applicationId, input.applicationId))
      .limit(1);
    if (!offerRow?.orgId) return null;
    orgId = offerRow.orgId;
    [app] = await db
      .select({ id: applications.id, stage: applications.stage })
      .from(applications)
      .where(and(eq(applications.id, input.applicationId), eq(applications.orgId, offerRow.orgId)))
      .limit(1);
  }
  if (!app || !orgId) return null;
  const from = app.stage as Stage;
  if (from === input.toStage) return { from, to: input.toStage, unchanged: true };
  await db
    .update(applications)
    .set({
      stage: input.toStage,
      stageReason: input.reason?.trim() || null,
      lastActivityAt: new Date(),
    })
    .where(and(eq(applications.id, app.id), eq(applications.orgId, orgId)));
  const { recordStageTransition } = await import("./stage-events.server");
  await recordStageTransition({
    orgId,
    applicationId: app.id,
    fromStage: from,
    toStage: input.toStage,
    actor: actor ? actorLabel(actor) : "candidate",
    cause: "offer",
    reason: input.reason?.trim() || null,
  });
  return { from, to: input.toStage, unchanged: false };
}

/** Attach this organisation's candidates to one of its requisitions. */
/**
 * A CV a portal limited to the role it was for (job-channels.ts, migration
 * 0045) is never added to another role — by a person or an agent.
 */
export function assertReusable(
  rows: { name: string; poolUse: string; poolUseSource: string | null }[],
): void {
  const limited = rows.filter((r) => r.poolUse === "role_only");
  if (!limited.length) return;
  const via = limited[0]!.poolUseSource;
  throw new Error(
    `${limited.map((r) => r.name).join(", ")} came from ${via ? sourceLabel(via) : "a portal"}, whose terms limit the CV to the role it was for — it cannot be added to another role.`,
  );
}

export async function addApplicationsCore(
  actor: LifecycleActor,
<<<<<<< refactor
  input: {
    requisitionId: string;
    candidateIds: string[];
    source: string;
    /** Portal CVs limited to their role may return to that role (§8: onboarding.functions parity). */
    skipReusable?: boolean;
    /** Entry stage instead of the DB default "applied" (§8: createCandidate parity — sourced only; phase-5 review P3). */
    entryStage?: "applied" | "sourced";
  },
): Promise<{ added: number; alreadyInPipeline?: string[] }> {
||||||| 60c03b7
  input: { requisitionId: string; candidateIds: string[]; source: string },
): Promise<{ added: number; alreadyInPipeline?: string[] }> {
=======
  input: { requisitionId: string; candidateIds: string[]; source: string; byAgent?: boolean },
): Promise<{
  added: number;
  alreadyInPipeline?: string[];
  /** In another open role's interviews or offer: agents skip them, people are told. */
  activeElsewhere?: { name: string; code: string; title: string; stage: string }[];
}> {
>>>>>>> live 0d8455a
  const [requisition] = await db
    .select({ id: requisitions.id })
    .from(requisitions)
    .where(and(eq(requisitions.id, input.requisitionId), eq(requisitions.orgId, actor.orgId)))
    .limit(1);
  if (!requisition) throw new Error("Requisition not found");
  const owned = await db
    .select({
      id: candidates.id,
      name: candidates.fullName,
      poolUse: candidates.poolUse,
      poolUseSource: candidates.poolUseSource,
    })
    .from(candidates)
    .where(and(inArray(candidates.id, input.candidateIds), eq(candidates.orgId, actor.orgId)));
  if (owned.length !== new Set(input.candidateIds).size) {
    throw new Error("Some candidates are not in this organisation's talent pool.");
  }
<<<<<<< refactor
  if (!input.skipReusable) assertReusable(owned);
||||||| 60c03b7
  assertReusable(owned);
=======
  assertReusable(owned);
  // One live pipeline per candidate: someone interviewing or holding an offer in
  // another open role is not added by an agent; a person may, and is told where.
  const { activeElsewhere } = await import("./one-pipeline.server");
  const busy = await activeElsewhere(actor.orgId, input.candidateIds, input.requisitionId);
  const busyList = owned
    .filter((o) => busy.has(o.id))
    .map((o) => ({ name: o.name, ...busy.get(o.id)! }));
  const toAdd = input.byAgent
    ? input.candidateIds.filter((id) => !busy.has(id))
    : input.candidateIds;
  if (!toAdd.length) return { added: 0, ...(busyList.length ? { activeElsewhere: busyList } : {}) };
>>>>>>> live 0d8455a
  // Someone already in the role (another agent or a person added them) is not an
  // error: skipped, and reported back by name.
  const inserted = await db
    .insert(applications)
    .values(
      toAdd.map((candidateId) => ({
        requisitionId: input.requisitionId,
        candidateId,
        orgId: actor.orgId,
        source: input.source,
        // createCandidate parity (§9): referrals and sourced portal entries
        // land at "sourced"; the plain attach keeps the DB default "applied".
        ...(input.entryStage ? { stage: input.entryStage } : null),
      })),
    )
    .onConflictDoNothing({ target: [applications.requisitionId, applications.candidateId] })
    .returning({ candidateId: applications.candidateId });
  const addedIds = new Set(inserted.map((r) => r.candidateId));
  const alreadyIn = owned
    .filter((o) => toAdd.includes(o.id) && !addedIds.has(o.id))
    .map((o) => o.name);
  return {
    added: inserted.length,
    ...(alreadyIn.length ? { alreadyInPipeline: alreadyIn } : {}),
    ...(busyList.length ? { activeElsewhere: busyList } : {}),
  };
}

export async function addCandidateNoteCore(
  actor: LifecycleActor,
  input: { candidateId: string; body: string; authorName?: string | null },
): Promise<{ id: string }> {
  const [c] = await db
    .select({ id: candidates.id })
    .from(candidates)
    .where(and(eq(candidates.id, input.candidateId), eq(candidates.orgId, actor.orgId)))
    .limit(1);
  if (!c) throw new Error("Candidate not found");
  const [row] = await db
    .insert(candidateNotes)
    .values({
      orgId: actor.orgId,
      candidateId: c.id,
      authorId: actor.userId,
      authorName: input.authorName ?? actorLabel(actor),
      body: input.body,
    })
    .returning({ id: candidateNotes.id });
  return { id: row!.id };
}

const INTERVIEW_STAGES: Stage[] = ["l1", "l2", "l3"];
export const PRE_INTERVIEW: Stage[] = [
  "sourced",
  "applied",
  "ai_screened",
  "shortlisted",
  "on_hold",
  "reserve",
];

const CALL_WAITING = {
  requested: "a screening call is waiting for approval",
  approved: "a screening call is booked",
  dialling: "the screening call is being placed right now",
  in_progress: "the screening call is under way right now",
  callback: "they asked to be called back",
  no_answer: "the screening call went unanswered and will be retried",
  failed: "the screening call did not connect and will be retried",
} as const;
type WaitingStatus = keyof typeof CALL_WAITING;

/**
 * Why the candidate cannot move into an interview yet because their screening
 * call is still arranged — or null. Says when it is due, in the org's time zone.
 */
export async function openScreeningCall(
  orgId: string,
  applicationId: string,
): Promise<string | null> {
  const [call] = await db
    .select({
      status: screeningCalls.status,
      dueAt: screeningCalls.dueAt,
      name: candidates.fullName,
    })
    .from(screeningCalls)
    .innerJoin(candidates, eq(candidates.id, screeningCalls.candidateId))
    .where(
      and(
        eq(screeningCalls.orgId, orgId),
        eq(screeningCalls.applicationId, applicationId),
        eq(screeningCalls.purpose, "screening"),
        inArray(screeningCalls.status, Object.keys(CALL_WAITING) as WaitingStatus[]),
      ),
    )
    .orderBy(desc(screeningCalls.createdAt))
    .limit(1);
  if (!call) return null;
  let when = "";
  if (call.dueAt) {
    const { getOrgEmailSettings, formatInOrgTZ } = await import("@ats/comms/server");
    when = ` — due ${formatInOrgTZ(call.dueAt, (await getOrgEmailSettings(orgId)).timezone)}`;
  }
  const who = call.name?.split(" ")[0] || "The candidate";
  return `Not moved: ${who}'s screening is not finished — ${CALL_WAITING[call.status as WaitingStatus]}${when}. Wait for the call, or cancel it on their Phone screening card first.`;
}

/** Screening evidence for an application: a screening call, a completed assessment or an AI screen. */
export async function screeningOnRecord(orgId: string, applicationId: string): Promise<boolean> {
  const [r] = (await db.execute(sql`
    select (
      exists (select 1 from screening_runs s where s.application_id = ${applicationId} and s.org_id = ${orgId})
      or exists (select 1 from ai_interviews i where i.application_id = ${applicationId} and i.org_id = ${orgId})
      or exists (
        select 1 from candidate_assessments c join applications a
          on a.candidate_id = c.candidate_id and a.requisition_id = c.requisition_id
        where a.id = ${applicationId} and c.org_id = ${orgId} and c.status = 'completed'
      )
    ) as ok`)) as unknown as { ok: boolean }[];
  return Boolean(r?.ok);
}

/**
 * Close a closed role's open applications: kept for later, reason "Role closed",
 * recorded as stage events; waiting screening calls cancelled. Idempotent.
 */
export async function closeApplicationsForRole(
  orgId: string,
  requisitionId: string,
  actorLabel: string,
): Promise<number> {
  const open = await db
    .select({ id: applications.id, stage: applications.stage })
    .from(applications)
    .where(
      and(
        eq(applications.orgId, orgId),
        eq(applications.requisitionId, requisitionId),
        inArray(applications.stage, CLOSE_WITH_ROLE),
      ),
    );
  if (!open.length) return 0;
  const ids = open.map((a) => a.id);
  await db
    .update(applications)
    .set({ stage: "reserve", stageReason: ROLE_CLOSED_REASON, lastActivityAt: new Date() })
    .where(and(eq(applications.orgId, orgId), inArray(applications.id, ids)));
  await db
    .update(screeningCalls)
    .set({ status: "cancelled", dueAt: null, endReason: ROLE_CLOSED_REASON, updatedAt: new Date() })
    .where(
      and(
        eq(screeningCalls.orgId, orgId),
        inArray(screeningCalls.applicationId, ids),
        inArray(screeningCalls.status, [
          "requested",
          "approved",
          "callback",
          "no_answer",
          "failed",
        ]),
      ),
    );
  const { recordStageTransitions } = await import("./stage-events.server");
  await recordStageTransitions(
    open.map((a) => ({
      orgId,
      applicationId: a.id,
      fromStage: a.stage as Stage,
      toStage: "reserve" as Stage,
      actor: actorLabel,
      reason: ROLE_CLOSED_REASON,
    })),
  );
  return open.length;
}
