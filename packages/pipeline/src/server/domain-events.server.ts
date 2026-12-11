/**
 * @ats/pipeline's domain-event subscribers (map §5). requisition.closed (live
 * 0d8455a, one live pipeline): closing a role closes its open applications.
 * Everyone still before an offer is kept for later with the reason "Role
 * closed", and their waiting screening calls are cancelled. Live called
 * closeApplicationsForRole directly from the requisition close. Requisitions
 * sits below pipeline in the L3 chain, so it announces the close and pipeline
 * subscribes. Registered by the app (pipeline-ports.server wirePipelinePorts).
 */
import { onDomainEvent } from "@ats/kernel/server";
import { closeApplicationsForRole } from "./pipeline.server";

async function requisitionClosed(e: { orgId: string; payload?: Record<string, unknown> }) {
  const requisitionId =
    typeof e.payload?.["requisitionId"] === "string" ? e.payload["requisitionId"] : null;
  if (!requisitionId) return;
  const a = e.payload?.["actor"] as { memberEmail?: unknown } | undefined;
  const email = typeof a?.memberEmail === "string" ? a.memberEmail : "system";
  await closeApplicationsForRole(
    e.orgId,
    requisitionId,
    e.payload?.["via"] === "agent" ? `${email} (via agent)` : email,
  );
}

let registered = false;
/** Register pipeline's subscribers (idempotent). */
export function registerPipelineDomainEvents(): void {
  if (registered) return;
  registered = true;
  onDomainEvent("requisition.closed", requisitionClosed);
}
