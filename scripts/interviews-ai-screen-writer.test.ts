/**
 * Stage-writer re-point: saveAiInterview's AI-screening completion goes
 * through moveStageCore (stage-writers.md §5, the AI-interview write), not a
 * direct `applications.stage` update.
 *
 * Structural: the handler has no column write of its own and calls the core
 * with toStage "ai_screened". Behavioural: the core call the handler makes
 * (member actor labelled actorOf(context), reason "AI screening completed")
 * leaves the same column and journal row the inline write did: stage,
 * stageReason, one stage_events row with the same actor and reason.
 *
 * Run: DATABASE_URL=postgres://…/atsagent_<track>_test SESSION_SECRET=… bun test scripts/interviews-ai-screen-writer.test.ts
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";

const { db } = await import("@ats/db/server");
const { applications, candidates, organizations, requisitions, stageEvents, users } =
  await import("../apps/web/drizzle/schema");
const { moveStageCore } = await import("../apps/web/src/lib/pipeline.server");

const stamp = Date.now();
let orgId: string;
let userId: string;
let appId: string;
const label = `hr-${stamp}@aiscreen.test`;

beforeAll(async () => {
  if (!["127.0.0.1", "localhost", "::1"].includes(new URL(process.env.DATABASE_URL!).hostname))
    throw new Error("Refusing non-local database");
  orgId = (
    await db
      .insert(organizations)
      .values({ name: "AI Screen Writer Org", slug: `aiscr-${stamp}`, status: "active" })
      .returning({ id: organizations.id })
  )[0]!.id;
  userId = (await db.insert(users).values({ email: label }).returning({ id: users.id }))[0]!.id;
  const reqId = (
    await db
      .insert(requisitions)
      .values({
        orgId,
        code: `REQ-AIS-${stamp}`,
        title: "AI Intern",
        status: "approved",
        createdBy: userId,
      } as never)
      .returning({ id: requisitions.id })
  )[0]!.id;
  const candId = (
    await db
      .insert(candidates)
      .values({ orgId, fullName: "AI Screen Cand", email: `cand-${stamp}@aiscreen.test` } as never)
      .returning({ id: candidates.id })
  )[0]!.id;
  appId = (
    await db
      .insert(applications)
      .values({ orgId, requisitionId: reqId, candidateId: candId, stage: "applied" } as never)
      .returning({ id: applications.id })
  )[0]!.id;
});

afterAll(async () => {
  await db.delete(organizations).where(eq(organizations.id, orgId));
  await db.delete(users).where(eq(users.id, userId));
});

describe("saveAiInterview → moveStageCore", () => {
  test("structural: the handler writes no stage itself and calls the core", async () => {
    const src = await Bun.file(
      new URL("../apps/web/src/lib/interviews.functions.ts", import.meta.url),
    ).text();
    const start = src.indexOf("export const saveAiInterview");
    expect(start).toBeGreaterThan(-1);
    const next = src.indexOf("\nexport const ", start + 1);
    const nextFn = src.indexOf("\nconst ", start + 1);
    const end = Math.min(...[next, nextFn, src.length].filter((i) => i > start));
    const body = src.slice(start, end);
    expect(body).not.toMatch(/\.set\(\{[^}]*\bstage\s*:/);
    expect(body).not.toContain("recordStageTransition");
    expect(body).toMatch(/moveStageCore\([\s\S]*toStage:\s*"ai_screened"/);
    expect(body).toContain("memberEmail: actorOf(context)");
  });

  test("behavioural: same column and journal row as the inline write", async () => {
    const r = await moveStageCore(
      { orgId, userId, memberEmail: label },
      { applicationId: appId, toStage: "ai_screened", reason: "AI screening completed" },
    );
    expect(r).toMatchObject({ from: "applied", to: "ai_screened", unchanged: false });
    const [app] = await db
      .select({ stage: applications.stage, stageReason: applications.stageReason })
      .from(applications)
      .where(eq(applications.id, appId));
    expect(app).toEqual({ stage: "ai_screened", stageReason: "AI screening completed" });
    const events = await db
      .select({
        from: stageEvents.fromStage,
        to: stageEvents.toStage,
        actor: stageEvents.actor,
        reason: stageEvents.reason,
      })
      .from(stageEvents)
      .where(and(eq(stageEvents.applicationId, appId), eq(stageEvents.toStage, "ai_screened")));
    expect(events).toEqual([
      { from: "applied", to: "ai_screened", actor: label, reason: "AI screening completed" },
    ]);
  });

  test("a second save is a no-op (already ai_screened), as the inline guard was", async () => {
    const r = await moveStageCore(
      { orgId, userId, memberEmail: label },
      { applicationId: appId, toStage: "ai_screened", reason: "AI screening completed" },
    );
    expect(r.unchanged).toBe(true);
  });
});
