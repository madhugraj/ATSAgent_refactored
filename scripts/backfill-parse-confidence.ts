/**
 * Backfill parse confidence (docs/match-evaluation-plan.md §6) for one
 * organisation's CV versions that have none, or were computed by an older rule
 * version. No AI calls; safe to re-run.
 *
 *   bun scripts/backfill-parse-confidence.ts --org <org id> [--limit 5000]
 */
import { parseArgs } from "node:util";
import { and, eq, isNull, ne, or } from "drizzle-orm";

const { values } = parseArgs({
  options: { org: { type: "string" }, limit: { type: "string", default: "5000" } },
});
if (!values.org) throw new Error("--org <organisation id> is required");
const orgId = values.org;

const { db } = await import("@ats/db/server");
const { withOrg } = await import("../apps/web/src/server/org-scope");
const { candidateCvVersions } = await import("../apps/web/drizzle/schema");
const { CONFIDENCE_VERSION } = await import("../apps/web/src/lib/match-confidence");
const { computeParseConfidence } =
  await import("../apps/web/src/server/match-eval/confidence.server");

await withOrg(orgId, async () => {
  const rows = await db
    .select({ id: candidateCvVersions.id })
    .from(candidateCvVersions)
    .where(
      and(
        eq(candidateCvVersions.orgId, orgId),
        or(
          isNull(candidateCvVersions.parseConfidenceVersion),
          ne(candidateCvVersions.parseConfidenceVersion, CONFIDENCE_VERSION),
        ),
      ),
    )
    .limit(Number(values.limit));
  let done = 0;
  for (const r of rows) {
    if (await computeParseConfidence(orgId, r.id)) done++;
  }
  console.log(`Parse confidence computed for ${done} of ${rows.length} CV version(s).`);
});
process.exit(0);
