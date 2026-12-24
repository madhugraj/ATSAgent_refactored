/**
 * Nightly match-evaluation check (docs/match-evaluation-plan.md §9–§10): for
 * every organisation with match reviews, gather a review batch when its check
 * cadence says one is due, and refresh its fix proposals. Each organisation
 * runs inside withOrg. Called by the platform scheduler with the cron secret;
 * never public, and it copies nothing to training data (an admin approves a
 * batch for that).
 */
import { createFileRoute } from "@tanstack/react-router";

import { authenticateCronRequest } from "@/server/cron-auth";

async function run(request: Request) {
  const denied = await authenticateCronRequest(request);
  if (denied) return denied;
  const { orgsWithReviews, sweepOrg } = await import("@/server/match-eval/fixes.server");
  const { withOrg } = await import("@/server/org-scope");
  const { log } = await import("@/server/log");
  const summary = { orgs: 0, batches: 0, proposals: 0, failed: 0 };
  for (const orgId of await orgsWithReviews()) {
    summary.orgs++;
    try {
      const r = await withOrg(orgId, () => sweepOrg(orgId));
      if (r.batch) summary.batches++;
      summary.proposals += r.proposals;
    } catch (e) {
      summary.failed++;
      log.warn("match_eval.sweep_failed", { org_id: orgId, error: e as Error });
    }
  }
  return Response.json(summary);
}

export const Route = createFileRoute("/api/public/match-eval-sweep")({
  server: { handlers: { POST: ({ request }) => run(request) } },
});
