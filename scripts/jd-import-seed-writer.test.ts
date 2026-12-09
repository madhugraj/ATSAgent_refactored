/**
 * Stage-writer re-point N1 (stage-writers.md §11): seedFromTwin copies a JD
 * variant's twin pipeline through addApplicationsCore (entryStage "sourced",
 * source "seeded") instead of a bulk insert of its own.
 *
 * Parity: copied candidates land at "sourced"; role_only portal CVs, merged
 * records and rejected/declined applications are never copied; a candidate
 * already in the variant's pipeline is skipped, not duplicated, and not
 * counted.
 *
 * Run: DATABASE_URL=postgres://…/atsagent_<track>_test SESSION_SECRET=… bun test scripts/jd-import-seed-writer.test.ts
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";

const { db } = await import("@ats/db/server");
const { applications, candidates, organizations, requisitions, users } =
  await import("../apps/web/drizzle/schema");
const { seedFromTwin } = await import("../apps/web/src/lib/jd-import.server");

const stamp = Date.now();
const email = `hr-${stamp}@seed.test`;
let orgId: string;
let userId: string;
let twin: string;
let variant: string;

async function cand(n: string, extra: Record<string, unknown> = {}) {
  return (
    await db
      .insert(candidates)
      .values({
        orgId,
        fullName: `Seed ${n}`,
        email: `seed-${n}-${stamp}@seed.test`,
        ...extra,
      } as never)
      .returning({ id: candidates.id })
  )[0]!.id;
}
async function apply(reqId: string, candidateId: string, stage = "applied") {
  await db
    .insert(applications)
    .values({ orgId, requisitionId: reqId, candidateId, stage } as never);
}

beforeAll(async () => {
  if (!["127.0.0.1", "localhost", "::1"].includes(new URL(process.env.DATABASE_URL!).hostname))
    throw new Error("Refusing non-local database");
  orgId = (
    await db
      .insert(organizations)
      .values({ name: "Seed Writer Org", slug: `seed-${stamp}`, status: "active" })
      .returning({ id: organizations.id })
  )[0]!.id;
  userId = (await db.insert(users).values({ email }).returning({ id: users.id }))[0]!.id;
  const mk = async (code: string) =>
    (
      await db
        .insert(requisitions)
        .values({ orgId, code, title: "AI Intern", status: "approved", createdBy: userId } as never)
        .returning({ id: requisitions.id })
    )[0]!.id;
  twin = await mk(`REQ-TW-${stamp}`);
  variant = await mk(`REQ-VA-${stamp}`);
});

afterAll(async () => {
  await db.delete(organizations).where(eq(organizations.id, orgId));
  await db.delete(users).where(eq(users.id, userId));
});

describe("seedFromTwin → addApplicationsCore", () => {
  test("copies eligible candidates at sourced/seeded; skips the rest", async () => {
    const ok1 = await cand("ok1");
    const ok2 = await cand("ok2");
    const already = await cand("already");
    const limited = await cand("limited", { poolUse: "role_only", poolUseSource: "naukri" });
    const rejected = await cand("rejected");
    for (const c of [ok1, ok2, already, limited]) await apply(twin, c, "shortlisted");
    await apply(twin, rejected, "rejected");
    await apply(variant, already, "l1");

    const added = await seedFromTwin({ orgId, userId, memberEmail: email }, twin, variant);
    expect(added).toBe(2);

    const rows = await db
      .select({
        candidateId: applications.candidateId,
        stage: applications.stage,
        source: applications.source,
      })
      .from(applications)
      .where(and(eq(applications.orgId, orgId), eq(applications.requisitionId, variant)));
    const byId = new Map(rows.map((r) => [r.candidateId, r]));
    expect(byId.get(ok1)).toMatchObject({ stage: "sourced", source: "seeded" });
    expect(byId.get(ok2)).toMatchObject({ stage: "sourced", source: "seeded" });
    expect(byId.get(already)?.stage).toBe("l1"); // untouched, not duplicated
    expect(byId.has(limited)).toBe(false);
    expect(byId.has(rejected)).toBe(false);
    expect(rows.length).toBe(3);
  });

  test("a second seed adds nothing", async () => {
    expect(await seedFromTwin({ orgId, userId, memberEmail: email }, twin, variant)).toBe(0);
  });
});
