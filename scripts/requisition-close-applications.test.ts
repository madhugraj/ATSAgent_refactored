/**
 * Closing a role closes its open applications through the kernel
 * applications-close port (sync 0d8455a, ruling 34). Live awaits
 * closeApplicationsForRole with no catch, so a failed close FAILS the
 * requisition close and the person sees the error. An unregistered port must
 * throw too: a silent skip would leave candidates waiting on a closed role.
 * Run: DATABASE_URL=… bun test scripts/requisition-close-applications.test.ts
 */
process.env["SECRET_ENCRYPTION_KEY"] ??= Buffer.alloc(32, 7).toString("base64");

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

const { db } = await import("@ats/db/server");
const { organizations, orgMembers, requisitions, userRoles, users } =
  await import("../apps/web/drizzle/schema");
const kernel = await import("@ats/kernel/server");
const lifecycle = await import("@ats/requisitions/server");

const stamp = Date.now();
let orgId: string;
let userId: string;
const email = `close-${stamp}@close.test`;

const mkReq = async () =>
  (
    await db
      .insert(requisitions)
      .values({
        orgId,
        code: `RC${stamp}-${Math.random().toString(36).slice(2, 7)}`,
        title: `Closing Role ${Math.random().toString(36).slice(2, 6)}`,
        location: "Chennai",
        status: "approved",
        createdBy: userId,
      } as never)
      .returning({ id: requisitions.id })
  )[0]!.id;
const statusOf = async (id: string) =>
  (
    await db
      .select({ status: requisitions.status })
      .from(requisitions)
      .where(eq(requisitions.id, id))
  )[0]!.status;
const actor = () => ({ orgId, userId, memberEmail: email });

beforeAll(async () => {
  orgId = (
    await db
      .insert(organizations)
      .values({ name: "Close Port", slug: `closeport-${stamp}`, status: "active" })
      .returning({ id: organizations.id })
  )[0]!.id;
  userId = (await db.insert(users).values({ email }).returning({ id: users.id }))[0]!.id;
  await db
    .insert(orgMembers)
    .values({ orgId, userId, email, status: "active", isOwner: true } as never);
  await db.insert(userRoles).values({ userId, orgId, role: "hr_head" } as never);
});

afterAll(async () => {
  kernel.registerApplicationsClosePort(null);
  await db.delete(organizations).where(eq(organizations.id, orgId));
  await db.delete(users).where(eq(users.id, userId));
});

describe("requisition close → applications-close port", () => {
  test("the port is awaited with the org, the role and the actor label", async () => {
    const calls: [string, string, string][] = [];
    kernel.registerApplicationsClosePort(async (o, r, a) => {
      calls.push([o, r, a]);
    });
    const id = await mkReq();
    await lifecycle.advanceRequisitionCore(actor(), { id, status: "closed" });
    expect(calls).toEqual([[orgId, id, email]]);
  });

  test("a failing close fails the requisition close (as live: no catch)", async () => {
    kernel.registerApplicationsClosePort(async () => {
      throw new Error("applications close failed");
    });
    const id = await mkReq();
    await expect(
      lifecycle.advanceRequisitionCore(actor(), { id, status: "closed" }),
    ).rejects.toThrow("applications close failed");
  });

  test("an unregistered port throws instead of skipping silently", async () => {
    kernel.registerApplicationsClosePort(null);
    const id = await mkReq();
    await expect(
      lifecycle.advanceRequisitionCore(actor(), { id, status: "closed" }),
    ).rejects.toThrow(/applications-close port not registered/);
    // The status write happens before the close, exactly as in live, where a
    // throwing closeApplicationsForRole also leaves the status written.
    expect(await statusOf(id)).toBe("closed");
  });
});
