/**
 * Roles run from the hiring desk: a hiring thread is linked to the
 * requisition. On these the person picks who is screened (desk "screen these"),
 * so nothing automatic shortlists — the scorer ranks and records, the pick is
 * the decision (no shortlist event, no "you're shortlisted" e-mail).
 *
 * The pipeline reaches this through the kernel's desk-roles port (map §11
 * ruling 12): it registers at load, and boot.ts plus the voice worker entry
 * import it, so every process that moves stages is wired.
 */
import { and, eq, inArray } from "drizzle-orm";

import { registerDeskRolesPort } from "@ats/kernel/server";
import { hiringConversations } from "@db/schema";
import { db } from "../server/db";
import { markWired } from "../boot-wired";

export async function deskRequisitions(
  orgId: string,
  requisitionIds: string[],
): Promise<Set<string>> {
  const ids = [...new Set(requisitionIds.filter(Boolean))];
  if (!ids.length) return new Set();
  const rows = await db
    .select({ id: hiringConversations.requisitionId })
    .from(hiringConversations)
    .where(
      and(
        eq(hiringConversations.orgId, orgId),
        eq(hiringConversations.kind, "hiring"),
        inArray(hiringConversations.requisitionId, ids),
      ),
    );
  return new Set(rows.map((r) => r.id).filter((x): x is string => Boolean(x)));
}

let wired = false;
/**
 * Explicit registration (called by boot.ts / the voice worker): a called named
 * import cannot be tree-shaken from the production build, unlike a bare
 * side-effect import. Idempotent; also runs at load for direct importers (tests).
 */
export function wireDeskRolesPort(): void {
  if (wired) return;
  wired = true;
  markWired("desk-roles-port");
  registerDeskRolesPort(deskRequisitions);
}

wireDeskRolesPort();
