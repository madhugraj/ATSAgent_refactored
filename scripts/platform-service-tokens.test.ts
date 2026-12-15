/**
 * The service-token server functions behind the platform console's Service
 * tokens page (apps/web/src/lib/platform-service-tokens.functions.ts, Phase 9c):
 *  - both listServiceTokens and rotateServiceTokenFn are platform-admin only
 *    (no session, an ordinary signed-in user: refused, nothing written);
 *  - listServiceTokens returns metadata only — never the token, nor its
 *    ciphertext, nor the column that holds it;
 *  - a rotation returns the token once, stores only its encryption, and
 *    writes an audit row that names the service but carries no token.
 * Runs through the shared server-fn harness against a real local database.
 *
 * The encryption key is generated per run; fixture values are fake.
 * Run: DATABASE_URL=postgres://…/atsagent_test SESSION_SECRET=… bun test scripts/platform-service-tokens.test.ts
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";

const previousKey = process.env["SECRET_ENCRYPTION_KEY"];
process.env["SECRET_ENCRYPTION_KEY"] ??= randomBytes(32).toString("base64");

const { db } = await import("../apps/web/src/server/db");
const { auditLog, platformAdmins, serviceTokens, users } =
  await import("../apps/web/drizzle/schema");
const { createSession, SESSION_COOKIE } = await import("../apps/web/src/server/identity");
const { decryptSecret, encryptSecret } = await import("../apps/web/src/server/crypto");
const harness = await import("./helpers/server-fn-harness");

type Exec = Parameters<typeof harness.executeAsUser>[0];

const FAKE_TOKEN = "test-token-not-real";
const stamp = Date.now();
const adminEmail = `sta-admin-${stamp}@example.test`;
const memberEmail = `sta-member-${stamp}@example.test`;
const fixtureService = `zz-test-${stamp}`;
// A real allow-listed service that no test or deploy depends on; its row (if
// any) is saved first and put back afterwards.
const ROTATED = "_template";

const { module: fns, cleanup } = await harness.createExecutableServerFn(
  new URL("../apps/web/src/lib/platform-service-tokens.functions.ts", import.meta.url),
);
const listServiceTokens = fns.listServiceTokens as Exec;
const rotateServiceTokenFn = fns.rotateServiceTokenFn as Exec;

let adminId: string;
let memberId: string;
let adminCookie: string;
let memberCookie: string;
let fixtureCiphertext: string;
let savedRotated: (typeof serviceTokens.$inferSelect)[] = [];

const rotatedRow = () => db.select().from(serviceTokens).where(eq(serviceTokens.service, ROTATED));

async function refused(fn: Exec, cookie: string, data: unknown): Promise<string> {
  try {
    await harness.executeAsUser(fn, cookie, data);
  } catch (e) {
    return (e as Error).message;
  }
  throw new Error("expected a refusal");
}

beforeAll(async () => {
  const url = process.env["DATABASE_URL"] ?? "";
  if (!["127.0.0.1", "localhost", "::1"].includes(new URL(url).hostname))
    throw new Error("Refusing non-local database");

  [{ id: adminId }] = await db
    .insert(users)
    .values({ email: adminEmail, emailConfirmedAt: new Date() })
    .returning({ id: users.id });
  [{ id: memberId }] = await db
    .insert(users)
    .values({ email: memberEmail, emailConfirmedAt: new Date() })
    .returning({ id: users.id });
  await db.insert(platformAdmins).values({ email: adminEmail, userId: adminId });
  adminCookie = `${SESSION_COOKIE}=${await createSession(adminId)}`;
  memberCookie = `${SESSION_COOKIE}=${await createSession(memberId)}`;

  savedRotated = await rotatedRow();
  fixtureCiphertext = encryptSecret(FAKE_TOKEN);
  await db.insert(serviceTokens).values({
    service: fixtureService,
    tokenEncrypted: fixtureCiphertext,
    allowedFeatures: [],
    rotatedBy: adminId,
  });
});

afterAll(async () => {
  await cleanup();
  await db.delete(serviceTokens).where(eq(serviceTokens.service, fixtureService));
  await db.delete(serviceTokens).where(eq(serviceTokens.service, ROTATED));
  if (savedRotated.length) await db.insert(serviceTokens).values(savedRotated);
  await db.delete(platformAdmins).where(eq(platformAdmins.email, adminEmail));
  // Sessions cascade; service_tokens.rotated_by is set null.
  await db.delete(users).where(inArray(users.id, [adminId, memberId]));
  if (previousKey === undefined) delete process.env["SECRET_ENCRYPTION_KEY"];
  else process.env["SECRET_ENCRYPTION_KEY"] = previousKey;
});

describe("platform-admin gate", () => {
  test("no session: both functions refuse", async () => {
    expect(await refused(listServiceTokens, "", {})).toMatch(/authorization/i);
    expect(await refused(rotateServiceTokenFn, "", { service: ROTATED })).toMatch(/authorization/i);
  });

  test("a signed-in user who is not a platform admin is refused, and nothing is written", async () => {
    const before = await rotatedRow();
    expect(await refused(listServiceTokens, memberCookie, {})).toBe("Super-user access only.");
    expect(
      await refused(rotateServiceTokenFn, memberCookie, { service: ROTATED, allowedFeatures: [] }),
    ).toBe("Super-user access only.");
    expect(await rotatedRow()).toEqual(before);
  });

  test("a service outside the allow-list is rejected before anything is stored", async () => {
    const msg = await refused(rotateServiceTokenFn, adminCookie, { service: "not-a-service" });
    expect(msg).toMatch(/invalid/i);
    const rows = await db
      .select({ id: serviceTokens.id })
      .from(serviceTokens)
      .where(eq(serviceTokens.service, "not-a-service"));
    expect(rows).toEqual([]);
  });
});

describe("listServiceTokens returns metadata only", () => {
  test("a platform admin sees each service's dates and rotating user, never the token", async () => {
    const list = (await harness.executeAsUser(listServiceTokens, adminCookie, {})) as Record<
      string,
      unknown
    >[];
    const mine = list.find((r) => r["service"] === fixtureService);
    expect(mine).toMatchObject({ allowedFeatures: [], rotatedByEmail: adminEmail });
    expect(typeof mine!["rotatedAt"]).toBe("string");
    expect(typeof mine!["createdAt"]).toBe("string");
    for (const r of list)
      expect(Object.keys(r).sort()).toEqual([
        "allowedFeatures",
        "createdAt",
        "rotatedAt",
        "rotatedByEmail",
        "service",
      ]);
    const wire = JSON.stringify(list);
    expect(wire).not.toContain(FAKE_TOKEN);
    expect(wire).not.toContain(fixtureCiphertext);
    expect(wire).not.toMatch(/token_?encrypted/i);
  });
});

describe("rotateServiceTokenFn", () => {
  test("returns the new token once, stores only its encryption, and audits without it", async () => {
    const res = (await harness.executeAsUser(rotateServiceTokenFn, adminCookie, {
      service: ROTATED,
      allowedFeatures: [],
    })) as { ok: boolean; token: string };
    expect(res.ok).toBe(true);
    expect(res.token).toMatch(/^svc_[A-Za-z0-9_-]{43}$/);

    const [row] = await rotatedRow();
    expect(row!.tokenEncrypted).not.toContain(res.token);
    expect(decryptSecret(row!.tokenEncrypted)).toBe(res.token);
    expect(row!.allowedFeatures).toEqual([]);
    expect(row!.rotatedBy).toBe(adminId);

    const list = (await harness.executeAsUser(listServiceTokens, adminCookie, {})) as {
      service: string;
      rotatedByEmail: string | null;
    }[];
    expect(list.find((r) => r.service === ROTATED)?.rotatedByEmail).toBe(adminEmail);
    expect(JSON.stringify(list)).not.toContain(res.token);

    const audits = await db
      .select()
      .from(auditLog)
      .where(
        and(
          eq(auditLog.action, "internal.service_token.rotated"),
          eq(auditLog.actorUserId, adminId),
        ),
      );
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      actor: adminEmail,
      entityType: "service_token",
      entityId: row!.id,
      detail: { service: ROTATED, allowedFeatures: [] },
    });
    expect(JSON.stringify(audits)).not.toContain(res.token);
  });
});
