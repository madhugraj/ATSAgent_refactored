/**
 * Stage-writer re-point: submitScorecardCore's plan progression goes through
 * moveStageCore (stage-writers.md §5, scorecard write), not a direct
 * `applications.stage` update. The member path is covered end-to-end by
 * interviews-domain / panel-review / extra-round; this file pins the
 * private-link panelist (userId null) — the core journals their label and
 * still refuses HR-controlled targets without a member session.
 *
 * Run: DATABASE_URL=postgres://…/atsagent_<track>_test SESSION_SECRET=… bun test scripts/interviews-scorecard-writer.test.ts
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
const label = `hr-${stamp}@scw.test`;

beforeAll(async () => {
  if (!["127.0.0.1", "localhost", "::1"].includes(new URL(process.env.DATABASE_URL!).hostname))
    throw new Error("Refusing non-local database");
  orgId = (
    await db
      .insert(organizations)
      .values({ name: "Scorecard Writer Org", slug: `scw-${stamp}`, status: "active" })
      .returning({ id: organizations.id })
  )[0]!.id;
  userId = (await db.insert(users).values({ email: label }).returning({ id: users.id }))[0]!.id;
  const reqId = (
    await db
      .insert(requisitions)
      .values({
        orgId,
        code: `REQ-SCW-${stamp}`,
        title: "AI Intern",
        status: "approved",
        createdBy: userId,
      } as never)
      .returning({ id: requisitions.id })
  )[0]!.id;
  const candId = (
    await db
      .insert(candidates)
      .values({ orgId, fullName: "Scorecard Cand", email: `cand-${stamp}@scw.test` } as never)
      .returning({ id: candidates.id })
  )[0]!.id;
  appId = (
    await db
      .insert(applications)
      .values({ orgId, requisitionId: reqId, candidateId: candId, stage: "l1" } as never)
      .returning({ id: applications.id })
  )[0]!.id;
});

afterAll(async () => {
  await db.delete(organizations).where(eq(organizations.id, orgId));
  await db.delete(users).where(eq(users.id, userId));
});

describe("submitScorecardCore → moveStageCore", () => {
  test("structural: the scorecard progression writes no stage itself", async () => {
    const src = await Bun.file(
      new URL("../apps/web/src/lib/interviews-core.server.ts", import.meta.url),
    ).text();
    const start = src.indexOf("export async function submitScorecardCore");
    const end = src.indexOf("\nexport ", start + 1);
    const body = src.slice(start, end);
    expect(start).toBeGreaterThan(-1);
    expect(body).not.toMatch(/\.set\(\{[^}]*\bstage\s*:/);
    expect(body).not.toContain("recordStageTransition");
    expect(body).toMatch(/moveStageCore\(/);
  });

  test("a private-link panelist's progression journals their label", async () => {
    const ext = `external:panel-${stamp}@scw.test`;
    const r = await moveStageCore(
      { orgId, userId: null, memberEmail: ext },
      { applicationId: appId, toStage: "l2", reason: "L1 verdict: select", note: "Strong" },
    );
    expect(r).toMatchObject({ from: "l1", to: "l2", unchanged: false });
    const [app] = await db
      .select({
        stage: applications.stage,
        stageReason: applications.stageReason,
        stageNote: applications.stageNote,
      })
      .from(applications)
      .where(eq(applications.id, appId));
    expect(app).toEqual({ stage: "l2", stageReason: "L1 verdict: select", stageNote: "Strong" });
    const events = await db
      .select({ actor: stageEvents.actor, reason: stageEvents.reason })
      .from(stageEvents)
      .where(and(eq(stageEvents.applicationId, appId), eq(stageEvents.toStage, "l2")));
    expect(events).toEqual([{ actor: ext, reason: "L1 verdict: select" }]);
  });

  test("…and never moves anyone into an HR-controlled stage", async () => {
    await expect(
      moveStageCore(
        { orgId, userId: null, memberEmail: "external:x@scw.test" },
        { applicationId: appId, toStage: "offer_pending", reason: "L2 verdict: select" },
      ),
    ).rejects.toThrow(/requires a member session/);
  });
});
