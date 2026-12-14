/**
 * Daily automatic deletion of expired candidate personal data
 * (docs/security/dpdp-rights-retention.md §3.3). Cron only (CRON_SECRET);
 * rate-limited with every /api/public path.
 */
import { createFileRoute } from "@tanstack/react-router";

import { authenticateCronRequest } from "@/server/cron-auth";

async function run(request: Request) {
  const denied = await authenticateCronRequest(request);
  if (denied) return denied;
  const { runRetentionForAll } = await import("@/lib/retention.server");
  return Response.json(await runRetentionForAll());
}

export const Route = createFileRoute("/api/public/retention-purge")({
  server: { handlers: { POST: ({ request }) => run(request) } },
});
