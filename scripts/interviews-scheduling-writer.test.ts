/**
 * Stage-writer re-point: scheduleInterviewCore parks the application on
 * l{n} through moveStageCore (cause "interview_scheduled"), with map §11
 * ruling 18's pre-checks BEFORE anything is written:
 * - a pre-interview candidate whose screening call is still arranged → the
 *   booking is refused: no interviews row, no invite, stage unchanged;
 * - no screening on record → booked, and the trail says so honestly
 *   ("Screening skipped: interview booked with no screening call, assessment
 *   or AI screen on record") in stage_events and stageReason;
 * - screened candidate → "L{n} interview scheduled", candidate-silent;
 * - a round they cannot move into (already further on) → booked, no move.
 *
 * Run: DATABASE_URL=postgres://…/atsagent_<track>_test SESSION_SECRET=… bun test scripts/interviews-scheduling-writer.test.ts
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";

const { db } = await import("@ats/db/server");
const {
  aiInterviews,
  applications,
  candidates,
  emailOutbox,
  interviews,
  organizations,
  requisitions,
  screeningCalls,
  stageEvents,
  users,
} = await import("../apps/web/drizzle/schema");
const { scheduleInterviewCore } = await import("../apps/web/src/lib/interviews.functions");

const stamp = Date.now();
const HR = `hr-${stamp}@sched.test`;
const SKIP =
  "Screening skipped: interview booked with no screening call, assessment or AI screen on record";
let orgId: string;
let userId: string;
let reqId: string;

async function application(stage: string, n: string) {
  const [c] = await db
    .insert(candidates)
    .values({ orgId, fullName: `Sched ${n}`, email: `sched-${n}-${stamp}@sched.test` } as never)
    .returning({ id: candidates.id });
  const [a] = await db
    .insert(applications)
    .values({ orgId, requisitionId: reqId, candidateId: c!.id, stage } as never)
    .returning({ id: applications.id });
  return { appId: a!.id, candidateId: c!.id };
}
const book = (applicationId: string) =>
  scheduleInterviewCore(
    { orgId, actor: HR },
    {
      applicationId,
      level: 1,
      interviewer: "HR head",
      interviewerEmail: null,
      scheduledAt: new Date(Date.now() + 86_400_000).toISOString(),
      durationMins: 60,
      mode: "phone",
    },
  );
const roundsOf = async (applicationId: string) =>
  (
    await db
      .select({ id: interviews.id })
      .from(interviews)
      .where(and(eq(interviews.orgId, orgId), eq(interviews.applicationId, applicationId)))
  ).length;
const mailsOf = async (applicationId: string) =>
  (
    await db
      .select({ id: emailOutbox.id })
      .from(emailOutbox)
      .where(and(eq(emailOutbox.orgId, orgId), eq(emailOutbox.applicationId, applicationId)))
  ).length;
const appRow = async (applicationId: string) =>
  (
    await db
      .select({ stage: applications.stage, stageReason: applications.stageReason })
      .from(applications)
      .where(eq(applications.id, applicationId))
  )[0]!;
const journal = async (applicationId: string) =>
  db
    .select({ to: stageEvents.toStage, actor: stageEvents.actor, reason: stageEvents.reason })
    .from(stageEvents)
    .where(and(eq(stageEvents.applicationId, applicationId), eq(stageEvents.toStage, "l1")));

beforeAll(async () => {
  if (!["127.0.0.1", "localhost", "::1"].includes(new URL(process.env.DATABASE_URL!).hostname))
    throw new Error("Refusing non-local database");
  orgId = (
    await db
      .insert(organizations)
      .values({ name: "Scheduling Writer Org", slug: `sched-${stamp}`, status: "active" })
      .returning({ id: organizations.id })
  )[0]!.id;
  userId = (await db.insert(users).values({ email: HR }).returning({ id: users.id }))[0]!.id;
  reqId = (
    await db
      .insert(requisitions)
      .values({
        orgId,
        code: `REQ-SCH-${stamp}`,
        title: "AI Intern",
        status: "approved",
        createdBy: userId,
      } as never)
      .returning({ id: requisitions.id })
  )[0]!.id;
});

afterAll(async () => {
  await db.delete(organizations).where(eq(organizations.id, orgId));
  await db.delete(users).where(eq(users.id, userId));
});

describe("scheduleInterviewCore → moveStageCore (ruling 18)", () => {
  test("an arranged screening call refuses the booking before anything is written", async () => {
    const { appId, candidateId } = await application("shortlisted", "call");
    await db.insert(screeningCalls).values({
      orgId,
      candidateId,
      applicationId: appId,
      purpose: "screening",
      status: "approved",
    } as never);
    await expect(book(appId)).rejects.toThrow(/screening is not finished/);
    expect(await roundsOf(appId)).toBe(0);
    expect(await mailsOf(appId)).toBe(0);
    expect((await appRow(appId)).stage).toBe("shortlisted");
    expect(await journal(appId)).toEqual([]);
  });

  test("a round they cannot move into is booked without a stage move, as before", async () => {
    const { appId } = await application("l2", "later");
    await book(appId);
    expect(await roundsOf(appId)).toBe(1);
    expect((await appRow(appId)).stage).toBe("l2");
    expect(await journal(appId)).toEqual([]);
  });

  test("no screening on record: booked, with the honest skip note", async () => {
    const { appId } = await application("shortlisted", "skip");
    await book(appId);
    expect(await roundsOf(appId)).toBe(1);
    expect(await appRow(appId)).toEqual({ stage: "l1", stageReason: SKIP });
    expect(await journal(appId)).toEqual([{ to: "l1", actor: HR, reason: SKIP }]);
  });

  test("screened candidate: booked as 'L1 interview scheduled'", async () => {
    const { appId } = await application("shortlisted", "ok");
    await db.insert(aiInterviews).values({
      orgId,
      applicationId: appId,
      jdMatchScore: 80,
      skillsetScore: 80,
      transcript: "t",
      summary: "s",
    } as never);
    await book(appId);
    expect(await appRow(appId)).toEqual({ stage: "l1", stageReason: "L1 interview scheduled" });
    expect(await journal(appId)).toEqual([
      { to: "l1", actor: HR, reason: "L1 interview scheduled" },
    ]);
  });
});
