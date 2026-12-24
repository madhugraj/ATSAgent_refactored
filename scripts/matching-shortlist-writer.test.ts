/**
 * Stage-writer guard for the matching auto-shortlist (applied -> shortlisted).
 *
 * Since live #281 the writer lives in match-persist.server.ts (live moved it out of
 * matching.functions.ts) and keeps live's atomic guard: ONE conditional UPDATE ... WHERE
 * stage = 'applied' RETURNING, journalled once. moveStageCore has no expected-from stage, so
 * routing through it would bring back the double-journal race live fixed. It is therefore a
 * TEMPORARY known writer (scripts/pipeline.test.ts KNOWN_STAGE_WRITERS). After the cut-over:
 * give moveStageCore an expected-from stage, repoint this writer, delete the exception, and
 * restore the moveStageCore structural assertions in this file (change PR, reviewer needed).
 *
 * Structural: the RPC handler only delegates (no column write, no journal call); in
 * match-persist.server.ts the stage write comes AFTER the match_scores insert (ordering is
 * load-bearing), keeps the `stage === "applied"` pre-check AND the atomic guard, and journals
 * only when the guarded update moved a row. Behavioural: the AI path of moveStageCore (used by
 * autoscore) journals actor "ai" with the score reason and never needs a member session.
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

describe("persistMatchResult auto-shortlist (temporary known writer)", () => {
  test("structural: handler delegates; atomic guard kept; journal only if the update moved a row", async () => {
    const fnsSrc = await Bun.file(
      new URL("../apps/web/src/lib/matching.functions.ts", import.meta.url),
    ).text();
    const start = fnsSrc.indexOf("export const persistMatchResult");
    const end = fnsSrc.indexOf("\nexport const ", start + 1);
    const handler = fnsSrc.slice(start, end);
    expect(start).toBeGreaterThan(-1);
    expect(handler).toContain("persistMatchCore(context.orgId, data)");
    expect(handler).not.toMatch(/\.set\(\{[^}]*\bstage\s*:/);
    expect(handler).not.toContain("recordStageTransition");

    const src = await Bun.file(
      new URL("../apps/web/src/lib/match-persist.server.ts", import.meta.url),
    ).text();
    expect(src).toContain('application.stage === "applied"');
    const score = src.indexOf("insert(matchScores)");
    const write = src.indexOf('.set({ stage: "shortlisted"');
    const guard = src.indexOf('eq(applications.stage, "applied")', write);
    const returning = src.indexOf(".returning({ id: applications.id })", write);
    const bail = src.indexOf("if (!moved.length)", write);
    const journal = src.indexOf("recordStageTransition(", write);
    expect(score).toBeGreaterThan(-1);
    expect(write).toBeGreaterThan(score);
    expect(guard).toBeGreaterThan(write);
    expect(returning).toBeGreaterThan(guard);
    expect(bail).toBeGreaterThan(returning);
    expect(journal).toBeGreaterThan(bail);
    expect(src.slice(journal)).toMatch(/source:\s*"ai"/);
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
