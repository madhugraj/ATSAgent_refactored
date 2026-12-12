import { and, asc, desc, eq, inArray, or, sql } from "drizzle-orm";
import { agentPort } from "@ats/kernel/server";
import { createServerFn, createServerOnlyFn } from "@tanstack/react-start";
import { z } from "zod";

import { db } from "../server/db";
import {
  aiInterviews,
  applications,
  candidates,
  emailOutbox,
  evaluations,
  interviewConfirmations,
  interviews,
  orgMembers,
  panelists,
  organizations,
  requisitions,
} from "@db/schema";
import { assertRole, requireOrg, requirePanel } from "./auth.middleware";
import { requireCapability } from "./capabilities.server";
import { canMove, REASON_REQUIRED, STAGE_LABEL, type Stage } from "./lifecycle";
import { buildIcs } from "@ats/comms/shared";
import { meetingRefOf, type MeetingRef } from "./meeting-ref";
import * as core from "./interviews-core.server";
import {
  AiScreenSaveInput,
  OutcomeInput,
  ScheduleInput,
  ScorecardInput,
  UnavailableInput,
  actorOf,
} from "./interviews-core.server";
import type { ScorecardResult } from "./interviews-core.server";

export { nextStageFor, progressionFor, ScheduleInput } from "./interviews-core.server";
export type { ScorecardResult, ScheduleData } from "./interviews-core.server";
export const submitScorecardCore = createServerOnlyFn(core.submitScorecardCore);
export const markInterviewOutcomeCore = createServerOnlyFn(core.markInterviewOutcomeCore);
export const recordMissedRound = createServerOnlyFn(core.recordMissedRound);
export const interviewerUnavailableCore = createServerOnlyFn(core.interviewerUnavailableCore);
export const scheduleInterviewCore = createServerOnlyFn(core.scheduleInterviewCore);

export type MyInterview = {
  id: string;
  application_id: string;
  candidate_id: string;
  candidate_name: string;
  requisition_title: string;
  level: number;
  scheduled_at: string | null;
  duration_mins: number;
  mode: string;
  agenda: string | null;
  teams_link: string | null;
  status: string;
  stage: Stage;
  submitted: boolean;
  /** This round's name and competencies from the role's interview plan. */
  round_name: string | null;
  competencies: string[];
  /** The round's rubric: weight (missing = 1) and what a 1, 3 and 5 look like. */
  weights: Record<string, number>;
  anchors: Record<string, { low: string; mid: string; high: string }>;
  /** Everyone on the panel (names or emails). */
  panel: string[];
  /** Everyone on the panel with their address; `me` is the signed-in interviewer. */
  panel_people: { name: string; email: string; me: boolean }[];
  /** Panel members who have not scored yet (when I have). */
  waiting_for: string[];
  /** I said I cannot make this booked round (a stand-in is being arranged). */
  i_cannot_make_it: boolean;
  /** My accepted confirmation link token: changing the time or scorecard uses it. */
  change_token: string | null;
};

/** Every interview assigned to the signed-in user, newest first. */
export const myInterviews = createServerFn({ method: "GET" })
  .middleware([requirePanel, requireCapability("recruiting.interviews")])
  .handler(async ({ context }): Promise<MyInterview[]> => {
    const email = actorOf(context).toLowerCase();

    const mine = await db
      .select({
        id: interviews.id,
        applicationId: interviews.applicationId,
        level: interviews.level,
        scheduledAt: interviews.scheduledAt,
        durationMins: interviews.durationMins,
        mode: interviews.mode,
        agenda: interviews.agenda,
        teamsLink: interviews.teamsLink,
        status: interviews.status,
        interviewer: interviews.interviewer,
        interviewerEmail: interviews.interviewerEmail,
        panel: interviews.panel,
        unavailable: interviews.unavailable,
      })
      .from(interviews)
      .where(
        and(
          eq(interviews.orgId, context.orgId),
          or(
            sql`lower(${interviews.interviewerEmail}) = ${email}`,
            sql`lower(${interviews.interviewer}) = ${email}`,
            sql`${interviews.panel} @> ${JSON.stringify([{ email }])}::jsonb`,
          ),
        ),
      )
      .orderBy(asc(interviews.scheduledAt));
    if (!mine.length) return [];

    const appIds = [...new Set(mine.map((r) => r.applicationId))];
    const tokens = await db
      .select({
        interviewId: interviewConfirmations.interviewId,
        token: interviewConfirmations.token,
      })
      .from(interviewConfirmations)
      .where(
        and(
          eq(interviewConfirmations.orgId, context.orgId),
          inArray(
            interviewConfirmations.interviewId,
            mine.map((r) => r.id),
          ),
          eq(interviewConfirmations.party, "panelist"),
          eq(interviewConfirmations.state, "accepted"),
          sql`lower(${interviewConfirmations.email}) = ${email}`,
        ),
      );
    const [apps, evals] = await Promise.all([
      db
        .select({
          id: applications.id,
          stage: applications.stage,
          candidateId: applications.candidateId,
          requisitionId: applications.requisitionId,
        })
        .from(applications)
        .where(and(eq(applications.orgId, context.orgId), inArray(applications.id, appIds))),
      db
        .select({
          interviewId: evaluations.interviewId,
          by: sql<string>`lower(coalesce(${evaluations.evaluatorEmail}, ${evaluations.evaluator}, ''))`,
        })
        .from(evaluations)
        .where(
          and(eq(evaluations.orgId, context.orgId), inArray(evaluations.applicationId, appIds)),
        ),
    ]);

    const candIds = [...new Set(apps.map((a) => a.candidateId))];
    const reqIds = [...new Set(apps.map((a) => a.requisitionId))];
    const [cands, reqs] = await Promise.all([
      db
        .select({ id: candidates.id, fullName: candidates.fullName })
        .from(candidates)
        .where(and(eq(candidates.orgId, context.orgId), inArray(candidates.id, candIds))),
      db
        .select({ id: requisitions.id, title: requisitions.title })
        .from(requisitions)
        .where(and(eq(requisitions.orgId, context.orgId), inArray(requisitions.id, reqIds))),
    ]);

    const { planFor } = await import("./interview-plan.server");
    const { roundOf } = await import("./interview-plan");
    const plans = new Map<string, Awaited<ReturnType<typeof planFor>>["plan"]>();
    for (const id of reqIds) plans.set(id, (await planFor(context.orgId, id)).plan);
    const scoredBy = (interviewId: string) =>
      evals.filter((e) => e.interviewId === interviewId).map((e) => e.by);

    return mine.map((r) => {
      const app = apps.find((a) => a.id === r.applicationId);
      const round = app ? roundOf(plans.get(app.requisitionId)!, r.level) : null;
      const members = [
        ...(r.interviewerEmail ? [{ name: r.interviewer, email: r.interviewerEmail }] : []),
        ...(r.panel ?? []),
      ];
      const by = scoredBy(r.id);
      return {
        id: r.id,
        application_id: r.applicationId,
        candidate_id: app?.candidateId ?? "",
        candidate_name: cands.find((c) => c.id === app?.candidateId)?.fullName ?? "Candidate",
        requisition_title: reqs.find((q) => q.id === app?.requisitionId)?.title ?? "Requisition",
        level: r.level,
        scheduled_at: r.scheduledAt ? r.scheduledAt.toISOString() : null,
        duration_mins: r.durationMins,
        mode: r.mode,
        agenda: r.agenda,
        teams_link: r.teamsLink,
        status: r.status,
        stage: (app?.stage ?? "shortlisted") as Stage,
        submitted: by.includes(email),
        round_name: round?.name ?? null,
        competencies: round?.competencies ?? [],
        weights: round?.weights ?? {},
        anchors: round?.anchors ?? {},
        panel: members.map((m) => m.name ?? m.email),
        panel_people: members.map((m) => ({
          name: m.name ?? m.email,
          email: m.email.toLowerCase(),
          me: m.email.toLowerCase() === email,
        })),
        waiting_for: members
          .filter((m) => !by.includes(m.email.toLowerCase()))
          .map((m) => m.name ?? m.email),
        i_cannot_make_it: (r.unavailable ?? []).some((u) => u.email === email),
        change_token: tokens.find((t) => t.interviewId === r.id)?.token ?? null,
      };
    });
  });

/* ------------------------------------------------------ scorecard submit */

/**
 * The brief for one round the caller sits on: candidate profile, CV, the
 * round's focus and rubric, and (members only) match and screening highlights.
 * Refused unless the caller's email is on the round.
 */
export const myRoundBrief = createServerFn({ method: "GET" })
  .middleware([requirePanel, requireCapability("recruiting.interviews")])
  .validator((d: unknown) => z.object({ interviewId: z.string().uuid() }).parse(d))
  .handler(async ({ data, context }) => {
    const [r] = await db
      .select({
        interviewer: interviews.interviewer,
        interviewerEmail: interviews.interviewerEmail,
        panel: interviews.panel,
      })
      .from(interviews)
      .where(and(eq(interviews.id, data.interviewId), eq(interviews.orgId, context.orgId)))
      .limit(1);
    const { emailsOf } = await import("./interview-plan.server");
    const me = actorOf(context).toLowerCase();
    // Same membership test as myInterviews: interviewer, interviewer email or panel.
    if (!r || !(emailsOf(r).includes(me) || r.interviewer?.toLowerCase() === me))
      throw new Error("You are not on this interview's panel.");
    const { panelBrief } = await import("./panel-brief.server");
    const brief = await panelBrief(context.orgId, data.interviewId, { internal: true });
    if (!brief) throw new Error("Interview not found.");
    return brief;
  });

export const submitScorecard = createServerFn({ method: "POST" })
  .middleware([requirePanel, requireCapability("recruiting.interviews")])
  .validator((data: unknown) => ScorecardInput.parse(data))
  .handler(async ({ data, context }): Promise<ScorecardResult> =>
    submitScorecardCore(
      {
        orgId: context.orgId,
        userId: context.userId,
        email: actorOf(context),
        actor: actorOf(context),
      },
      data,
    ),
  );

/* ------------------------------------------------------- round outcomes */

export const markInterviewOutcome = createServerFn({ method: "POST" })
  .middleware([requirePanel, requireCapability("recruiting.interviews")])
  .validator((data: unknown) => OutcomeInput.parse(data))
  .handler(async ({ data, context }) =>
    markInterviewOutcomeCore(
      { orgId: context.orgId, userId: context.userId, email: actorOf(context) },
      data,
    ),
  );

/* --------------------------------------------- an interviewer can't make it */

export const interviewerUnavailable = createServerFn({ method: "POST" })
  .middleware([requirePanel, requireCapability("recruiting.interviews")])
  .validator((data: unknown) => UnavailableInput.parse(data))
  .handler(async ({ data, context }) =>
    interviewerUnavailableCore(
      { orgId: context.orgId, userId: context.userId, email: actorOf(context) },
      data,
    ),
  );

/* ------------------------------------------------------------- scheduling */

export const scheduleInterview = createServerFn({ method: "POST" })
  .middleware([requireOrg, requireCapability("recruiting.interviews")])
  .validator((data: unknown) => ScheduleInput.parse(data))
  .handler(async ({ data, context }) =>
    scheduleInterviewCore({ orgId: context.orgId, actor: actorOf(context) }, data),
  );

/* ------------------------------------------------------ AI screening filing */

/**
 * File a completed AI screening interview against an org-owned application and
 * park the application on "ai_screened". The legacy client never surfaced
 * failures of that stage bump, so it stays best-effort.
 */
export const saveAiInterview = createServerFn({ method: "POST" })
  .middleware([requireOrg, requireCapability("recruiting.interviews")])
  .validator((data: unknown) => AiScreenSaveInput.parse(data))
  .handler(async ({ data, context }) => {
    const [application] = await db
      .select({ id: applications.id, stage: applications.stage })
      .from(applications)
      .where(and(eq(applications.orgId, context.orgId), eq(applications.id, data.applicationId)))
      .limit(1);
    if (!application) throw new Error("Application not found");

    await db.insert(aiInterviews).values({
      applicationId: data.applicationId,
      orgId: context.orgId,
      jdMatchScore: data.jdMatchScore,
      skillsetScore: data.skillsetScore,
      transcript: data.transcript,
      summary: data.summary,
    });

    const from = application.stage as Stage;
    if (from !== "ai_screened") {
      if (!canMove(from, "ai_screened")) {
        throw new Error(
          `${STAGE_LABEL[from]} → ${STAGE_LABEL.ai_screened} is not an allowed transition.`,
        );
      }
      // Through the one stage writer (stage-writers §5, AI-interview path): the
      // core re-reads the row in-org, re-checks canMove, writes the column and
      // journals. The journal actor stays actorOf(context), as before.
      const { moveStageCore } = await import("./pipeline.server");
      await moveStageCore(
        { orgId: context.orgId, userId: context.userId, memberEmail: actorOf(context) },
        { applicationId: application.id, toStage: "ai_screened", reason: "AI screening completed" },
      );
    }
    return { ok: true as const };
  });
