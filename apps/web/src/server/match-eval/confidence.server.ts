/**
 * Confidence v1 on stored results (docs/match-evaluation-plan.md §6, phase 2).
 *
 * - Parse confidence is stored on the CV version (migration 0147) when its
 *   claims are extracted, filled in on read when missing or computed by an
 *   older rule version, and by `scripts/backfill-parse-confidence.ts`.
 * - Scoring and retrieval confidence are computed from the stored score each
 *   time they are read: they are cheap and never go stale.
 *
 * Every query carries the organisation. Nothing here calls an AI model.
 */
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";

import {
  applications,
  candidateCvVersions,
  candidates,
  matchReviewAnswers,
  matchReviews,
  matchScores,
  profileMatchScores,
  requisitions,
} from "@db/schema";
import {
  combine,
  CONFIDENCE_VERSION,
  parseConfidence,
  pipelineScoring,
  poolScoring,
  retrievalConfidence,
  type Agreement,
  type LayerConfidence,
  type MatchConfidence,
  type PoolRequirement,
} from "@/lib/match-confidence";
import { isDispute, type ReviewLayer } from "@/lib/match-review";
import { db } from "../db";
import { log } from "../log";

/** At most this many CV reads are computed on one read; the rest wait for the backfill. */
const PARSE_ON_READ = 40;

/** Compute and store the parse confidence of one CV version. */
export async function computeParseConfidence(
  orgId: string,
  versionId: string,
): Promise<LayerConfidence | null> {
  const [v] = await db
    .select({
      id: candidateCvVersions.id,
      text: candidateCvVersions.parsedText,
      email: candidates.email,
      phone: candidates.phone,
      years: candidates.experienceYears,
      history: candidates.employmentHistory,
      skills: candidates.skills,
      employer: candidates.currentEmployer,
    })
    .from(candidateCvVersions)
    .innerJoin(
      candidates,
      and(eq(candidates.id, candidateCvVersions.candidateId), eq(candidates.orgId, orgId)),
    )
    .where(and(eq(candidateCvVersions.id, versionId), eq(candidateCvVersions.orgId, orgId)))
    .limit(1);
  if (!v) return null;
  const c = parseConfidence({
    text: v.text,
    email: v.email,
    phone: v.phone,
    experienceYears: v.years === null ? null : Number(v.years),
    history: Array.isArray(v.history)
      ? (v.history as { start?: string; end?: string; company?: string }[])
      : [],
    skills: v.skills ?? [],
    currentEmployer: v.employer,
  });
  await db
    .update(candidateCvVersions)
    .set({
      parseConfidence: c.value.toFixed(3),
      parseChecks: c.checks,
      parseConfidenceVersion: CONFIDENCE_VERSION,
    })
    .where(and(eq(candidateCvVersions.id, v.id), eq(candidateCvVersions.orgId, orgId)));
  return c;
}

/** Never blocks the caller (claims extraction): a failure is logged and retried on read. */
export async function computeParseConfidenceSafe(orgId: string, versionId: string) {
  try {
    await computeParseConfidence(orgId, versionId);
  } catch (e) {
    log.warn("match_confidence.parse_failed", { org_id: orgId, error: e as Error });
  }
}

/** Each candidate's latest accepted CV version's parse confidence, computing what is missing. */
export async function parseConfidenceFor(
  orgId: string,
  candidateIds: string[],
): Promise<Map<string, LayerConfidence>> {
  const out = new Map<string, LayerConfidence>();
  if (!candidateIds.length) return out;
  const rows = await db
    .selectDistinctOn([candidateCvVersions.candidateId], {
      id: candidateCvVersions.id,
      candidateId: candidateCvVersions.candidateId,
      value: candidateCvVersions.parseConfidence,
      checks: candidateCvVersions.parseChecks,
      version: candidateCvVersions.parseConfidenceVersion,
    })
    .from(candidateCvVersions)
    .where(
      and(
        eq(candidateCvVersions.orgId, orgId),
        inArray(candidateCvVersions.candidateId, candidateIds),
        eq(candidateCvVersions.accepted, true),
      ),
    )
    .orderBy(candidateCvVersions.candidateId, desc(candidateCvVersions.submittedAt));
  let computed = 0;
  for (const r of rows) {
    if (r.value !== null && r.version === CONFIDENCE_VERSION) {
      out.set(r.candidateId, { value: Number(r.value), checks: r.checks ?? [] });
    } else if (computed < PARSE_ON_READ) {
      computed++;
      const c = await computeParseConfidence(orgId, r.id);
      if (c) out.set(r.candidateId, c);
    }
  }
  return out;
}

/**
 * How often reviewers agreed with the AI on scoring in this organisation
 * (weighted answers only). Used once there are 30 (plan §6).
 */
export async function scoringAgreement(orgId: string): Promise<Agreement> {
  const rows = await db
    .select({
      layer: matchReviewAnswers.layer,
      key: matchReviewAnswers.itemKey,
      answer: matchReviewAnswers.answer,
      ai: matchReviewAnswers.aiValue,
    })
    .from(matchReviewAnswers)
    .where(
      and(
        eq(matchReviewAnswers.orgId, orgId),
        eq(matchReviewAnswers.layer, "scoring"),
        sql`${matchReviewAnswers.weight} > 0`,
      ),
    )
    .orderBy(desc(matchReviewAnswers.createdAt))
    .limit(5000);
  const agreed = rows.filter(
    (r) =>
      !isDispute(
        r.layer as ReviewLayer,
        r.key,
        r.answer,
        ((r.ai as { value?: string } | null)?.value ?? null) as string | null,
      ),
  ).length;
  return { answers: rows.length, agreed };
}

export type CandidateConfidence = {
  pipeline: MatchConfidence | null;
  pool: MatchConfidence | null;
};

/** Confidence for a role's candidates, for both kinds of result. */
export async function matchConfidence(
  orgId: string,
  requisitionId: string,
  candidateIds: string[],
): Promise<Map<string, CandidateConfidence>> {
  const out = new Map<string, CandidateConfidence>();
  const ids = [...new Set(candidateIds)].slice(0, 120);
  if (!ids.length) return out;
  const [req] = await db
    .select({
      customWeights: requisitions.customWeights,
      location: requisitions.location,
      workMode: requisitions.workMode,
      experienceMin: requisitions.experienceMin,
      weightExperience: requisitions.weightExperience,
      weightEducation: requisitions.weightEducation,
      weightCareer: requisitions.weightCareer,
    })
    .from(requisitions)
    .where(and(eq(requisitions.id, requisitionId), eq(requisitions.orgId, orgId)))
    .limit(1);
  if (!req) return out;
  const [parse, agreement, pools, pipes, answered] = await Promise.all([
    parseConfidenceFor(orgId, ids),
    scoringAgreement(orgId),
    db
      .select({
        candidateId: profileMatchScores.candidateId,
        overall: profileMatchScores.overallScore,
        coarse: profileMatchScores.coarseScore,
        requirements: profileMatchScores.requirements,
      })
      .from(profileMatchScores)
      .where(
        and(
          eq(profileMatchScores.orgId, orgId),
          eq(profileMatchScores.requisitionId, requisitionId),
          inArray(profileMatchScores.candidateId, ids),
        ),
      ),
    db
      .selectDistinctOn([applications.candidateId], {
        candidateId: applications.candidateId,
        weights: matchScores.weights,
        skills: matchScores.skillsScore,
        experience: matchScores.experienceScore,
        career: matchScores.careerScore,
        impact: matchScores.impactScore,
        innovation: matchScores.innovationScore,
        education: matchScores.educationScore,
        social: matchScores.socialScore,
        overall: matchScores.overallScore,
        custom: matchScores.customScores,
        missing: matchScores.missingSkills,
      })
      .from(matchScores)
      .innerJoin(
        applications,
        and(eq(applications.id, matchScores.applicationId), eq(applications.orgId, orgId)),
      )
      .where(
        and(
          eq(matchScores.orgId, orgId),
          eq(applications.requisitionId, requisitionId),
          inArray(applications.candidateId, ids),
        ),
      )
      .orderBy(applications.candidateId, desc(matchScores.computedAt)),
    db
      .select({ candidateId: matchReviews.candidateId, n: sql<number>`count(*)::int` })
      .from(matchReviewAnswers)
      .innerJoin(
        matchReviews,
        and(eq(matchReviews.id, matchReviewAnswers.reviewId), eq(matchReviews.orgId, orgId)),
      )
      .where(
        and(
          eq(matchReviewAnswers.orgId, orgId),
          eq(matchReviews.requisitionId, requisitionId),
          inArray(matchReviews.candidateId, ids),
          isNull(matchReviews.staleAt),
          sql`${matchReviewAnswers.weight} > 0`,
        ),
      )
      .groupBy(matchReviews.candidateId),
  ]);
  const n = new Map(answered.map((a) => [a.candidateId, a.n]));
  // CV fields an accepted CV-reading fix watches: shown as less sure where the
  // role uses the field, unless a reviewer has settled it for that candidate.
  const { watchedParseFields, parseFieldChecks } = await import("./fixes.server");
  const { watchParse, fieldMatters, fieldSettled } = await import("@/lib/match-confidence");
  const watched = (await watchedParseFields(orgId)).filter((f) =>
    fieldMatters(f, {
      location: req.location,
      workMode: req.workMode,
      experienceMin: req.experienceMin,
      weights: {
        experience: req.weightExperience,
        education: req.weightEducation,
        career: req.weightCareer,
      },
    }),
  );
  if (watched.length) {
    const checks = await parseFieldChecks(orgId, ids, watched);
    for (const [id, p] of parse) {
      const open = watched.filter((f) => !fieldSettled(checks.get(`${id}|${f}`)));
      if (open.length) parse.set(id, watchParse(p, open) ?? p);
    }
  }
  const customWeight = new Map(req.customWeights.map((d) => [d.key, d.weight]));
  for (const id of ids) out.set(id, { pipeline: null, pool: null });
  for (const p of pools) {
    const reqs = p.requirements as PoolRequirement[];
    const musts = reqs.filter((r) => r.kind === "must");
    const score = p.overall ?? (p.coarse === null ? null : Math.round(Number(p.coarse) * 100));
    out.get(p.candidateId)!.pool = combine({
      parse: parse.get(p.candidateId) ?? null,
      retrieval: retrievalConfidence({
        score,
        mustShare: musts.length
          ? musts.filter((r) => r.verdict !== "missing").length / musts.length
          : null,
      }),
      scoring: reqs.length ? poolScoring(reqs, agreement) : null,
      answered: n.get(p.candidateId) ?? 0,
    });
  }
  for (const r of pipes) {
    const w = (r.weights ?? {}) as Record<string, number>;
    const parts = [
      { key: "skills", score: r.skills, weight: w["skills"] ?? 0 },
      { key: "experience", score: r.experience, weight: w["experience"] ?? 0 },
      { key: "career", score: r.career, weight: w["career"] ?? 0 },
      {
        key: "impact",
        score: Math.round(r.impact * 0.6 + r.innovation * 0.4),
        weight: w["impact"] ?? 0,
      },
      { key: "education", score: r.education, weight: w["education"] ?? 0 },
      { key: "social", score: r.social, weight: w["social"] ?? 0 },
      ...(r.custom ?? []).map((c) => ({
        key: `custom:${c.key}`,
        score: c.score,
        weight: customWeight.get(c.key) ?? 0,
      })),
    ];
    out.get(r.candidateId)!.pipeline = combine({
      parse: parse.get(r.candidateId) ?? null,
      retrieval: retrievalConfidence({ score: r.overall, mustShare: null }),
      scoring: pipelineScoring(parts, r.missing.length, agreement),
      answered: n.get(r.candidateId) ?? 0,
    });
  }
  // Phase 5: an organisation with enough answers sees calibrated figures.
  const { calibrationsFor } = await import("./calibration.server");
  const maps = await calibrationsFor(orgId);
  if (Object.keys(maps).length) {
    const { withCalibration } = await import("@/lib/match-confidence");
    for (const c of out.values()) {
      if (c.pipeline) c.pipeline = withCalibration(c.pipeline, maps);
      if (c.pool) c.pool = withCalibration(c.pool, maps);
    }
  }
  return out;
}
