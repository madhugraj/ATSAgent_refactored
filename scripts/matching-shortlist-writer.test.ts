/**
 * Stage-writer re-point: persistMatchResult's applied → shortlisted promotion
 * goes through moveStageCore with source "ai" (stage-writers.md §4), not a
 * direct `applications.stage` update plus its own journal call.
 *
 * Structural: no column write or journal call left in the handler; the core
 * call comes AFTER the match_scores insert (ordering is load-bearing) and
 * keeps the `stage === "applied"` guard. Behavioural: the AI path journals
 * actor "ai" with the score reason and never needs a member session.
 *
 * Run: DATABASE_URL=postgres://…/atsagent_<track>_test SESSION_SECRET=… bun test scripts/matching-shortlist-writer.test.ts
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
const label = `hr-${stamp}@mw.test`;

beforeAll(async () => {
  if (!["127.0.0.1", "localhost", "::1"].includes(new URL(process.env.DATABASE_URL!).hostname))
    throw new Error("Refusing non-local database");
  orgId = (
    await db
      .insert(organizations)
      .values({ name: "Match Writer Org", slug: `mw-${stamp}`, status: "active" })
      .returning({ id: organizations.id })
  )[0]!.id;
  userId = (await db.insert(users).values({ email: label }).returning({ id: users.id }))[0]!.id;
  const reqId = (
    await db
      .insert(requisitions)
      .values({
        orgId,
        code: `REQ-MW-${stamp}`,
        title: "AI Intern",
        status: "approved",
        createdBy: userId,
      } as never)
      .returning({ id: requisitions.id })
  )[0]!.id;
  const candId = (
    await db
      .insert(candidates)
      .values({ orgId, fullName: "Match Cand", email: `cand-${stamp}@mw.test` } as never)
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

describe("persistMatchResult → moveStageCore (source ai)", () => {
  test("structural: no direct write, core after the score insert, guard kept", async () => {
    const src = await Bun.file(
      new URL("../apps/web/src/lib/matching.functions.ts", import.meta.url),
    ).text();
    const start = src.indexOf("export const persistMatchResult");
    const end = src.indexOf("\nexport const ", start + 1);
    const body = src.slice(start, end);
    expect(start).toBeGreaterThan(-1);
    expect(body).not.toMatch(/\.set\(\{[^}]*\bstage\s*:/);
    expect(body).not.toContain("recordStageTransition");
    expect(body).toContain('application.stage === "applied"');
    const score = body.indexOf("insert(matchScores)");
    const core = body.indexOf("moveStageCore(");
    expect(score).toBeGreaterThan(-1);
    expect(core).toBeGreaterThan(score);
    expect(body.slice(core)).toMatch(/source:\s*"ai"/);
  });

  test("behavioural: the AI promotion journals actor ai with the score reason", async () => {
    const r = await moveStageCore(
      { orgId, userId: null, memberEmail: "ai" },
      {
        applicationId: appId,
        toStage: "shortlisted",
        reason: "Auto-shortlisted by matching score 88/100",
        source: "ai",
      },
    );
    expect(r).toMatchObject({ from: "applied", to: "shortlisted", unchanged: false });
    const [app] = await db
      .select({ stage: applications.stage })
      .from(applications)
      .where(eq(applications.id, appId));
    expect(app!.stage).toBe("shortlisted");
    const events = await db
      .select({ actor: stageEvents.actor, reason: stageEvents.reason })
      .from(stageEvents)
      .where(and(eq(stageEvents.applicationId, appId), eq(stageEvents.toStage, "shortlisted")));
    expect(events).toEqual([{ actor: "ai", reason: "Auto-shortlisted by matching score 88/100" }]);
  });
});
