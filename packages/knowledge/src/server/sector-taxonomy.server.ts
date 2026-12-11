/**
 * The tenant's sector taxonomy (sector_taxonomy_terms, owned by knowledge per
 * ruling 33): read with first-use seeding, and replace. Moved from
 * apps/web/src/lib/jd-import.server.ts; the JD import passes the platform
 * default sectors in (they live with the requirement profile, in requisitions).
 */
import { and, eq, notInArray } from "drizzle-orm";

import { db, sectorTaxonomyTerms } from "@ats/db/server";

/** The tenant's sector terms, seeding `seed` (the platform default) on first use. */
export async function sectorTerms(orgId: string, seed: readonly string[]): Promise<string[]> {
  const rows = await db
    .select({ term: sectorTaxonomyTerms.term })
    .from(sectorTaxonomyTerms)
    .where(eq(sectorTaxonomyTerms.orgId, orgId))
    .orderBy(sectorTaxonomyTerms.term);
  if (rows.length) return rows.map((r) => r.term);
  await db
    .insert(sectorTaxonomyTerms)
    .values(seed.map((term) => ({ orgId, term, seededDefault: true })))
    .onConflictDoNothing();
  return [...seed].sort();
}

/** Replace the tenant's sector terms (tenant governance; audited by the caller). */
export async function replaceSectorTerms(orgId: string, terms: string[]): Promise<string[]> {
  const clean = [...new Set(terms.map((t) => t.trim()).filter(Boolean))].slice(0, 100);
  if (!clean.length) throw new Error("Keep at least one sector.");
  await db.transaction(async (tx) => {
    await tx
      .delete(sectorTaxonomyTerms)
      .where(
        and(eq(sectorTaxonomyTerms.orgId, orgId), notInArray(sectorTaxonomyTerms.term, clean)),
      );
    await tx
      .insert(sectorTaxonomyTerms)
      .values(clean.map((term) => ({ orgId, term })))
      .onConflictDoNothing();
  });
  return clean.sort();
}
