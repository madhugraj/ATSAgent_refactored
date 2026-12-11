/**
 * Screening-kit core (runbook §3, extracted from screening.functions.ts before
 * the matching move): the org-scoped pairing loader and the kit builder the
 * recruiter's button, the background prep worker and the agents share.
 * Behaviour-identical; screening.functions keeps the same names as
 * server-only wrappers.
 */
import { and, desc, eq } from "drizzle-orm";

import { db } from "@ats/db/server";
import {
  applications,
  candidates,
  jobDescriptions,
  matchScores,
  requisitions,
  screeningKits,
} from "@ats/db/server";
import { buildScreeningKit, type ScreeningQuestion } from "./screening.server";

/**
 * Pull JD, requisition, candidate and the latest match for one pairing.
 * Every lookup carries the caller's org predicate — the candidate, the
 * requisition and the application must all belong to the caller's org.
 * Exported for the background prep worker (screening-prep.server.ts).
 */
export async function loadPairing(
  orgId: string,
  candidateId: string,
  requisitionId: string | null,
) {
  const [candidate] = await db
    .select()
    .from(candidates)
    .where(and(eq(candidates.id, candidateId), eq(candidates.orgId, orgId)))
    .limit(1);
  if (!candidate) throw new Error("Candidate not found");

  let requisition: typeof requisitions.$inferSelect | null = null;
  if (requisitionId) {
    const [row] = await db
      .select()
      .from(requisitions)
      .where(and(eq(requisitions.id, requisitionId), eq(requisitions.orgId, orgId)))
      .limit(1);
    requisition = row ?? null;
  }

  let application: { id: string } | null = null;
  if (requisitionId) {
    const [row] = await db
      .select({ id: applications.id })
      .from(applications)
      .where(
        and(
          eq(applications.candidateId, candidateId),
          eq(applications.requisitionId, requisitionId),
          eq(applications.orgId, orgId),
        ),
      )
      .orderBy(applications.appliedAt)
      .limit(1);
    application = row ?? null;
  }

  let jdText = "";
  if (requisitionId) {
    const [row] = await db
      .select({
        fullText: jobDescriptions.fullText,
        purpose: jobDescriptions.purpose,
        responsibilities: jobDescriptions.responsibilities,
        qualifications: jobDescriptions.qualifications,
      })
      .from(jobDescriptions)
      .where(
        and(eq(jobDescriptions.requisitionId, requisitionId), eq(jobDescriptions.orgId, orgId)),
      )
      .orderBy(desc(jobDescriptions.version))
      .limit(1);
    jdText =
      row?.fullText ??
      [row?.purpose, row?.responsibilities, row?.qualifications].filter(Boolean).join("\n\n") ??
      "";
  }
  if (!jdText && requisition) {
    jdText = [
      `Role: ${requisition.title}`,
      requisition.responsibilities ?? "",
      `Must-have: ${(requisition.mustHaveSkills ?? []).join(", ")}`,
      `Good to have: ${(requisition.goodToHaveSkills ?? []).join(", ")}`,
      requisition.educationRequirement ? `Qualification: ${requisition.educationRequirement}` : "",
    ]
      .filter(Boolean)
      .join("\n");
  }

  let match: {
    overallScore: number | null;
    rationale: string | null;
    missingSkills: string[];
    riskFlags: string[];
  } | null = null;
  if (application) {
    const [row] = await db
      .select({
        overallScore: matchScores.overallScore,
        rationale: matchScores.rationale,
        missingSkills: matchScores.missingSkills,
        riskFlags: matchScores.riskFlags,
      })
      .from(matchScores)
      .where(eq(matchScores.applicationId, application.id))
      .orderBy(desc(matchScores.computedAt))
      .limit(1);
    match = row ?? null;
  }

  return { candidate, requisition, application, jdText, match };
}

/* --------------------------------------------------------------- build kit */

/**
 * Resolve one pairing and build + insert a screening kit. Shared by the
 * recruiter's button (createScreeningKit) and the background prep worker —
 * one code path, so a background kit is indistinguishable from a manual one.
 * The caller has already established that candidateId/requisitionId live in
 * orgId (loadPairing re-checks every lookup).
 */
/** The candidate's completed written assessment for this role, for the call kit to build on. */
async function writtenAssessmentFor(orgId: string, candidateId: string, requisitionId: string) {
  const { candidateAssessments } = await import("@ats/db/server");
  const [a] = await db
    .select({
      score: candidateAssessments.mindsetScore,
      summary: candidateAssessments.summary,
      dimensions: candidateAssessments.dimensions,
      strengths: candidateAssessments.strengths,
      redFlags: candidateAssessments.redFlags,
    })
    .from(candidateAssessments)
    .where(
      and(
        eq(candidateAssessments.orgId, orgId),
        eq(candidateAssessments.candidateId, candidateId),
        eq(candidateAssessments.requisitionId, requisitionId),
        eq(candidateAssessments.status, "completed"),
      ),
    )
    .orderBy(desc(candidateAssessments.completedAt))
    .limit(1);
  if (!a) return null;
  return {
    score: a.score,
    summary: a.summary,
    areas: (Array.isArray(a.dimensions)
      ? (a.dimensions as { dimension?: string; score?: number }[])
      : []
    ).map((d) => ({ area: String(d.dimension ?? ""), score: d.score ?? null })),
    strengths: a.strengths ?? [],
    redFlags: a.redFlags ?? [],
  };
}

export async function prepareScreeningKitForPairing(input: {
  orgId: string;
  candidateId: string;
  requisitionId: string;
  /** Null for background prep — no signed-in user. */
  createdBy: string | null;
}): Promise<{ kitId: string; questions: ScreeningQuestion[]; focus_summary: string }> {
  const { candidate, requisition, application, jdText, match } = await loadPairing(
    input.orgId,
    input.candidateId,
    input.requisitionId,
  );
  if (!requisition) throw new Error("Pick the role this screening call is for.");
  if (!jdText.trim()) throw new Error("This role has no job description text yet.");

  const kit = await buildScreeningKit({
    orgId: input.orgId,
    role: requisition.title,
    jdText,
    mustHave: requisition.mustHaveSkills ?? [],
    goodToHave: requisition.goodToHaveSkills ?? [],
    experienceMin: requisition.experienceMin ?? 0,
    experienceMax: requisition.experienceMax ?? 0,
    budgetCtc: requisition.budgetCtc != null ? Number(requisition.budgetCtc) : null,
    currency: "INR",
    candidateName: candidate.fullName,
    resumeText: candidate.resumeText,
    candidateSkills: candidate.skills ?? [],
    experienceYears: Number(candidate.experienceYears) || 0,
    currentEmployer: candidate.currentEmployer,
    employmentHistory: candidate.employmentHistory,
    education: candidate.education,
    currentCtc: candidate.currentCtc != null ? Number(candidate.currentCtc) : null,
    expectedCtc: candidate.expectedCtc != null ? Number(candidate.expectedCtc) : null,
    noticePeriodDays: candidate.noticePeriodDays,
    location: candidate.location,
    matchRationale: match?.rationale ?? null,
    missingSkills: match?.missingSkills ?? [],
    riskFlags: match?.riskFlags ?? [],
    writtenAssessment: await writtenAssessmentFor(input.orgId, candidate.id, requisition.id),
    expertBrief: requisition.expertBrief ?? null,
  });

  const [row] = await db
    .insert(screeningKits)
    .values({
      orgId: input.orgId,
      candidateId: candidate.id,
      requisitionId: requisition.id,
      applicationId: application?.id ?? null,
      questions: kit.questions as never,
      focusSummary: kit.focus_summary,
      engine: kit.engine as never,
      createdBy: input.createdBy,
    })
    .returning({ id: screeningKits.id });
  if (!row) throw new Error("Could not save the screening kit");

  // `engine` stays server-internal (persisted above, logged in ai_usage_events).
  return { kitId: row.id, questions: kit.questions, focus_summary: kit.focus_summary };
}
