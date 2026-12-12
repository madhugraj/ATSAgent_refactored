/**
 * One open role per title, department and location (live
 * src/lib/one-pipeline.server.ts, sync 0d8455a). Requisitions owns the table,
 * so the duplicate-role check lives here; the one-live-pipeline half is in
 * @ats/pipeline one-pipeline.server.
 */
import { and, eq, sql } from "drizzle-orm";
import { db, requisitions } from "@ats/db/server";

/** Normalised title for duplicate-role checks. */
export const roleKey = (title: string) => title.trim().toLowerCase();

/**
 * An open role (not closed or rejected) with the same title, department and
 * location, or null. The same job in another city is a different role.
 */
export async function openRoleWithSameTitle(
  orgId: string,
  title: string,
  departmentId: string | null,
  location: string | null = null,
): Promise<{ code: string; status: string } | null> {
  const [row] = await db
    .select({ code: requisitions.code, status: requisitions.status })
    .from(requisitions)
    .where(
      and(
        eq(requisitions.orgId, orgId),
        sql`lower(trim(${requisitions.title})) = ${roleKey(title)}`,
        departmentId
          ? eq(requisitions.departmentId, departmentId)
          : sql`${requisitions.departmentId} is null`,
        sql`lower(trim(coalesce(${requisitions.location}, ''))) = ${(location ?? "").trim().toLowerCase()}`,
        sql`${requisitions.status} not in ('closed', 'rejected')`,
      ),
    )
    .limit(1);
  return row ?? null;
}
