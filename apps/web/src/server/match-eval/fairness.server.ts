/**
 * The adverse-impact check behind a weight proposal (plan §9): the role's
 * scored candidates, their observable groups, and the proposed weights.
 * Deterministic, no AI; every query carries the organisation.
 */
import { and, desc, eq } from "drizzle-orm";

import { applications, candidates, matchScores, requisitions } from "@db/schema";
import {
  experienceBand,
  fairnessCheck,
  proposeWeights,
  type FairnessCandidate,
  type FairnessResult,
  type Weights,
} from "@/lib/match-fairness";
import { db } from "../db";

export type WeightCheck = {
  current: Weights;
  proposed: Weights | null;
  custom: { key: string; label: string; hint: string; weight: number }[];
  fairness: FairnessResult | null;
};

/** The country part of a free-text location ("Pune, India" → "india"). */
const countryOf = (loc: string | null) => {
  const last = loc?.split(",").pop()?.trim().toLowerCase();
  return last ? last.slice(0, 60) : null;
};

export async function weightProposalCheck(
  orgId: string,
  requisitionId: string,
  lean: { dim: string; direction: string }[],
): Promise<WeightCheck | null> {
  const [rq] = await db
    .select({
      skills: requisitions.weightSkills,
      experience: requisitions.weightExperience,
      career: requisitions.weightCareer,
      impact: requisitions.weightImpact,
      education: requisitions.weightEducation,
      social: requisitions.weightSocial,
      custom: requisitions.customWeights,
    })
    .from(requisitions)
    .where(and(eq(requisitions.id, requisitionId), eq(requisitions.orgId, orgId)))
    .limit(1);
  if (!rq) return null;
  const { custom, ...current } = rq;
  const total = 100 - (custom ?? []).reduce((s, d) => s + d.weight, 0);
  const proposed = proposeWeights(current, lean, undefined, total);
  if (!proposed) return { current, proposed: null, custom: custom ?? [], fairness: null };
  const rows = await db
    .selectDistinctOn([applications.candidateId], {
      candidateId: applications.candidateId,
      source: applications.source,
      skills: matchScores.skillsScore,
      experience: matchScores.experienceScore,
      career: matchScores.careerScore,
      impact: matchScores.impactScore,
      innovation: matchScores.innovationScore,
      education: matchScores.educationScore,
      social: matchScores.socialScore,
      language: candidates.cvLanguage,
      location: candidates.location,
      years: candidates.experienceYears,
    })
    .from(matchScores)
    .innerJoin(
      applications,
      and(eq(applications.id, matchScores.applicationId), eq(applications.orgId, orgId)),
    )
    .innerJoin(
      candidates,
      and(eq(candidates.id, applications.candidateId), eq(candidates.orgId, orgId)),
    )
    .where(and(eq(matchScores.orgId, orgId), eq(applications.requisitionId, requisitionId)))
    .orderBy(applications.candidateId, desc(matchScores.computedAt))
    .limit(5000);
  const cands: FairnessCandidate[] = rows.map((r) => ({
    id: r.candidateId,
    parts: {
      skills: r.skills,
      experience: r.experience,
      career: r.career,
      // The pipeline scorer blends impact and innovation this way.
      impact: Math.round(r.impact * 0.6 + r.innovation * 0.4),
      education: r.education,
      social: r.social,
    },
    groups: {
      source: r.source ?? null,
      language: r.language ?? null,
      country: countryOf(r.location),
      experience: experienceBand(r.years === null ? null : Number(r.years)),
    },
  }));
  return {
    current,
    proposed,
    custom: custom ?? [],
    fairness: fairnessCheck(cands, current, proposed),
  };
}
