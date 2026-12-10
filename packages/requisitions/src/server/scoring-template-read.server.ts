/**
 * Organisation scoring template, read side: the template an organisation set
 * (or the platform default) and the requisition insert columns it gives a new
 * role. Split from scoring-template.server (the write side, which needs
 * requisitions.server) so requisitions.server can read the template without an
 * import cycle. scoring-template.server re-exports everything here.
 */
import { eq } from "drizzle-orm";

import { db, organizations } from "@ats/db/server";

export type ScoringTemplate = {
  skills: number;
  experience: number;
  career: number;
  impact: number;
  education: number;
  social: number;
  custom: { key: string; label: string; hint: string; weight: number }[];
};

/** The platform default split (the requisition column defaults). */
export const PLATFORM_DEFAULT_TEMPLATE: ScoringTemplate = {
  skills: 40,
  experience: 15,
  career: 10,
  impact: 10,
  education: 10,
  social: 15,
  custom: [],
};

export async function getScoringTemplate(
  orgId: string,
): Promise<{ template: ScoringTemplate; isDefault: boolean }> {
  const [row] = await db
    .select({ t: organizations.scoringTemplate })
    .from(organizations)
    .where(eq(organizations.id, orgId))
    .limit(1);
  return row?.t
    ? { template: row.t, isDefault: false }
    : { template: PLATFORM_DEFAULT_TEMPLATE, isDefault: true };
}

/** Requisition insert columns for the organisation's template (empty when none is set). */
export async function templateColumns(orgId: string): Promise<
  Partial<{
    weightSkills: number;
    weightExperience: number;
    weightCareer: number;
    weightImpact: number;
    weightEducation: number;
    weightSocial: number;
    customWeights: ScoringTemplate["custom"];
  }>
> {
  const { template, isDefault } = await getScoringTemplate(orgId);
  if (isDefault) return {};
  return {
    weightSkills: template.skills,
    weightExperience: template.experience,
    weightCareer: template.career,
    weightImpact: template.impact,
    weightEducation: template.education,
    weightSocial: template.social,
    customWeights: template.custom,
  };
}
