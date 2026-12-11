/**
 * Cut-over test plan §B/§C/§D: create SYNTHETIC test sign-ins in the restored
 * prod copy, one per role, in the two organisations with the most candidates
 * ("a" and "b"), so the flow walk and the comparison can sign in without anyone's
 * real account. Emails are @example.test, which the mailer skips.
 *
 *   DATABASE_URL=postgres:///atsagent_cutover_test PGHOST=/tmp/cutover-pg16 \
 *   CUTOVER_PASSWORD='…' bun scripts/cutover/setup-users.ts
 *
 * Refuses unless the DB is local AND named atsagent_cutover_test. Prints org ids
 * and synthetic emails only (plan §0.4). Each user belongs to ONE org, because
 * the app picks the caller's first active membership.
 */
import { and, desc, eq, sql as dsql } from "drizzle-orm";

// postgres.js takes the URL's hostname before PGHOST and ignores ?host=, so the copy
// is reached ONLY as DATABASE_URL=postgres:///atsagent_cutover_test + PGHOST=/tmp/….
const url = new URL(process.env["DATABASE_URL"] ?? "postgres://invalid");
const dbName = url.pathname.replace(/^\//, "");
if (url.hostname !== "" || !(process.env["PGHOST"] ?? "").startsWith("/tmp/"))
  throw new Error(
    "Refusing: use DATABASE_URL=postgres:///atsagent_cutover_test with PGHOST=/tmp/…",
  );
if (dbName !== "atsagent_cutover_test")
  throw new Error("Refusing: only the atsagent_cutover_test database");
const password = process.env["CUTOVER_PASSWORD"] ?? "";
if (password.length < 12) throw new Error("Set CUTOVER_PASSWORD (12+ characters)");

const { db, sql } = await import("../../apps/web/src/server/db");
{
  const [w] = await sql`select current_database() as db, inet_server_port() as port`;
  if (w?.["db"] !== "atsagent_cutover_test" || w?.["port"] !== null)
    throw new Error("Refusing: connected to something other than the socket-only copy");
}
const { hashPassword } = await import("../../apps/web/src/server/password");
const { candidates, orgMembers, userRoles, users } = await import("../../apps/web/drizzle/schema");

const ROLES = [
  "recruiter",
  "hiring_manager",
  "department_head",
  "hr_head",
  "president_cbo",
  "interviewer",
] as const;

const orgs = await db
  .select({ orgId: candidates.orgId, n: dsql<number>`count(*)::int` })
  .from(candidates)
  .groupBy(candidates.orgId)
  .orderBy(desc(dsql`count(*)`))
  .limit(2);
if (orgs.length < 2) throw new Error(`need 2 orgs with candidates, found ${orgs.length}`);

const passwordHash = await hashPassword(password);
const created: Array<{ email: string; tenant: string; role: string }> = [];

for (const [i, { orgId: maybeOrg, n }] of orgs.entries()) {
  if (!maybeOrg) throw new Error("candidates without an org");
  const orgId: string = maybeOrg;
  const tenant = i === 0 ? "a" : "b";
  console.log(`tenant ${tenant}: org ${orgId} (${n} candidates)`);
  for (const role of [...ROLES, "owner"] as const) {
    const email = `cutover-${role.replace("_", "-")}-${tenant}@example.test`;
    const [existing] = await db.select().from(users).where(eq(users.email, email)).limit(1);
    const user = existing
      ? (
          await db
            .update(users)
            .set({ passwordHash, emailConfirmedAt: new Date() })
            .where(eq(users.id, existing.id))
            .returning()
        )[0]!
      : (
          await db
            .insert(users)
            .values({
              email,
              fullName: `Cutover ${role} ${tenant}`,
              passwordHash,
              emailConfirmedAt: new Date(),
            })
            .returning()
        )[0]!;
    const [member] = await db
      .select({ id: orgMembers.id })
      .from(orgMembers)
      .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.email, email)))
      .limit(1);
    if (!member)
      await db.insert(orgMembers).values({
        orgId,
        userId: user.id,
        email,
        status: "active",
        isOwner: role === "owner",
        joinedAt: new Date(),
      });
    if (role !== "owner") {
      const [has] = await db
        .select({ id: userRoles.id })
        .from(userRoles)
        .where(
          and(eq(userRoles.userId, user.id), eq(userRoles.orgId, orgId), eq(userRoles.role, role)),
        )
        .limit(1);
      if (!has) await db.insert(userRoles).values({ userId: user.id, orgId, role });
    }
    created.push({ email, tenant, role });
  }
}

console.log(JSON.stringify(created.map(({ email }) => ({ email }))));
await sql.end();
