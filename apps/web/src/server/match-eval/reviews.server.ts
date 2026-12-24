/**
 * Match reviews, server side (docs/match-evaluation-plan.md §4–§7, phase 1).
 *
 * Every read and write carries an explicit organisation predicate; the form is
 * always rebuilt here from the stored score (never taken from the client), and
 * an answer is accepted only for a question that form asks. Reviews judge the
 * AI only: nothing here moves a candidate or contacts anyone. They are product
 * data, saved without training consent; nothing is copied to
 * training_feedback until a checked batch is approved (phase 4).
 */
import { and, desc, eq, ilike, inArray, isNull, ne, or, sql } from "drizzle-orm";

import {
  applications,
  candidateClaims,
  candidates,
  jobDescriptions,
  matchReviewAnswers,
  matchReviews,
  matchScores,
  profileMatchScores,
  requisitions,
} from "@db/schema";
import {
  answerProblem,
  answerWeight,
  contradictsEvidence,
  buildFormItems,
  needsCitation,
  type AnswerInput,
  type FormInput,
  type ReviewDraft,
  type ReviewForm,
  type ReviewSubject,
  type Verdict,
} from "@/lib/match-review";
import { db } from "../db";
import { log } from "../log";

/** Reviews a person gave directly (not decisions read as verdicts): one live per subject. */
const LIVE_ENTRIES: ("thumb" | "missing" | "workbench" | "spot_check")[] = [
  "thumb",
  "missing",
  "workbench",
  "spot_check",
];

export type SubjectRef = {
  requisitionId: string;
  candidateId: string;
  subjectKind: ReviewSubject;
};

type Loaded = {
  subjectId: string | null;
  computedAt: Date | null;
  applicationId: string | null;
  snapshot: Record<string, unknown>;
  input: FormInput;
  builtFrom: string;
  candidateLabel: string;
};

const num = (v: string | number | null | undefined) =>
  v === null || v === undefined || v === "" ? null : Number(v);

/** Read the judged result from the database; refuses what this organisation doesn't hold. */
export async function loadSubject(orgId: string, ref: SubjectRef): Promise<Loaded> {
  const [cand] = await db
    .select({
      id: candidates.id,
      fullName: candidates.fullName,
      experienceYears: candidates.experienceYears,
      currentEmployer: candidates.currentEmployer,
      location: candidates.location,
      education: candidates.education,
      skills: candidates.skills,
    })
    .from(candidates)
    .where(and(eq(candidates.id, ref.candidateId), eq(candidates.orgId, orgId)))
    .limit(1);
  if (!cand) throw new Error("That candidate is not in this organisation.");
  const [req] = await db
    .select({ id: requisitions.id, customWeights: requisitions.customWeights })
    .from(requisitions)
    .where(and(eq(requisitions.id, ref.requisitionId), eq(requisitions.orgId, orgId)))
    .limit(1);
  if (!req) throw new Error("That role is not in this organisation.");
  const [jd] = await db
    .select({ version: jobDescriptions.version })
    .from(jobDescriptions)
    .where(
      and(eq(jobDescriptions.requisitionId, ref.requisitionId), eq(jobDescriptions.orgId, orgId)),
    )
    .orderBy(desc(jobDescriptions.version))
    .limit(1);
  const jdLabel = jd ? `JD v${jd.version}` : "the role's inputs";

  const candidate: FormInput["candidate"] = {
    experience_years:
      num(cand.experienceYears) === null ? null : `${num(cand.experienceYears)} years`,
    current_employer: cand.currentEmployer,
    location: cand.location,
    education: cand.education,
    skills: cand.skills?.length ? cand.skills.join(", ") : null,
  };
  const base = { candidateLabel: cand.fullName ?? "Candidate" };

  if (ref.subjectKind === "pipeline_score") {
    const [row] = await db
      .select({
        id: matchScores.id,
        applicationId: matchScores.applicationId,
        computedAt: matchScores.computedAt,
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
        matched: matchScores.matchedSkills,
        missing: matchScores.missingSkills,
        recommendation: matchScores.recommendation,
        override: matchScores.recruiterOverride,
      })
      .from(matchScores)
      .innerJoin(
        applications,
        and(eq(applications.id, matchScores.applicationId), eq(applications.orgId, orgId)),
      )
      .where(
        and(
          eq(matchScores.orgId, orgId),
          eq(applications.requisitionId, ref.requisitionId),
          eq(applications.candidateId, ref.candidateId),
        ),
      )
      .orderBy(desc(matchScores.computedAt), desc(matchScores.id))
      .limit(1);
    if (!row) throw new Error("This candidate has no match score for this role yet.");
    const weights = (row.weights ?? {}) as Record<string, number>;
    const scores: Record<string, number> = {
      skills: row.skills,
      experience: row.experience,
      career: row.career,
      impact: Math.round(row.impact * 0.6 + row.innovation * 0.4),
      education: row.education,
      social: row.social,
    };
    const labels = new Map(req.customWeights.map((d) => [d.key, d]));
    const custom = (row.custom ?? []).map((c) => ({
      key: c.key,
      label: labels.get(c.key)?.label ?? c.key,
      weight: labels.get(c.key)?.weight ?? 0,
      score: c.score,
      evidence: c.evidence,
    }));
    return {
      ...base,
      subjectId: row.id,
      computedAt: row.computedAt,
      applicationId: row.applicationId,
      builtFrom: `${jdLabel} · this role's weights`,
      // What the reviewer saw. No model or vendor fields are read.
      snapshot: {
        overall: row.overall,
        weights,
        scores,
        custom,
        matchedSkills: row.matched,
        missingSkills: row.missing,
        recommendation: row.recommendation,
        override: row.override,
        computedAt: row.computedAt,
      },
      input: {
        subjectKind: "pipeline_score",
        candidate,
        pipeline: { weights, scores, custom, missingSkills: row.missing },
      },
    };
  }

  const [pool] = await db
    .select({
      id: profileMatchScores.id,
      computedAt: profileMatchScores.computedAt,
      overall: profileMatchScores.overallScore,
      coarse: profileMatchScores.coarseScore,
      rank: profileMatchScores.coarseRank,
      stage: profileMatchScores.reviewStage,
      requirements: profileMatchScores.requirements,
      decision: profileMatchScores.decision,
    })
    .from(profileMatchScores)
    .where(
      and(
        eq(profileMatchScores.orgId, orgId),
        eq(profileMatchScores.requisitionId, ref.requisitionId),
        eq(profileMatchScores.candidateId, ref.candidateId),
      ),
    )
    .limit(1);

  if (ref.subjectKind === "pool_rank") {
    if (!pool) throw new Error("This candidate is not ranked for this role.");
    const requirements = pool.requirements.map((r) => ({
      requirement: r.requirement,
      kind: r.kind,
      verdict: r.verdict,
      strength: r.strength ?? null,
      evidence: r.evidence.map((e) => ({ passage: e.passage, claimId: e.claimId })),
    }));
    return {
      ...base,
      subjectId: pool.id,
      computedAt: pool.computedAt,
      applicationId: null,
      builtFrom: `${jdLabel} · ${requirements.length} requirements`,
      snapshot: {
        overall: pool.overall,
        coarseScore: num(pool.coarse),
        rank: pool.rank,
        stage: pool.stage,
        requirements,
        decision: pool.decision,
        computedAt: pool.computedAt,
      },
      input: { subjectKind: "pool_rank", candidate, pool: { requirements } },
    };
  }

  // A CV the agents never showed: there is no score to judge, only whether it
  // belonged and where it should rank. Its quick-scan position, if any, is kept.
  return {
    ...base,
    subjectId: null,
    computedAt: null,
    applicationId: null,
    builtFrom: `${jdLabel} · reported as missed`,
    snapshot: {
      poolRank: pool?.rank ?? null,
      poolScore: pool ? (pool.overall ?? Math.round(Number(pool.coarse) * 100)) : null,
      poolStage: pool?.stage ?? null,
    },
    input: { subjectKind: "unsurfaced", candidate },
  };
}

/** The reviewer's own current review of this subject (same score version), if any. */
async function myReview(orgId: string, userId: string, ref: SubjectRef, computedAt: Date | null) {
  const [row] = await db
    .select({ id: matchReviews.id, verdict: matchReviews.verdict })
    .from(matchReviews)
    .where(
      and(
        eq(matchReviews.orgId, orgId),
        eq(matchReviews.reviewerUserId, userId),
        eq(matchReviews.requisitionId, ref.requisitionId),
        eq(matchReviews.candidateId, ref.candidateId),
        eq(matchReviews.subjectKind, ref.subjectKind),
        inArray(matchReviews.entry, LIVE_ENTRIES),
        isNull(matchReviews.staleAt),
        computedAt
          ? eq(matchReviews.subjectComputedAt, computedAt)
          : isNull(matchReviews.subjectComputedAt),
      ),
    )
    .orderBy(desc(matchReviews.updatedAt))
    .limit(1);
  return row ?? null;
}

/** The review form for one result: questions, citable CV lines, my earlier answers. */
export async function buildReviewForm(
  orgId: string,
  userId: string,
  ref: SubjectRef,
): Promise<ReviewForm> {
  const s = await loadSubject(orgId, ref);
  const claims = await db
    .select({
      id: candidateClaims.id,
      type: candidateClaims.claimType,
      value: candidateClaims.rawValue,
      passage: candidateClaims.passage,
    })
    .from(candidateClaims)
    .where(and(eq(candidateClaims.orgId, orgId), eq(candidateClaims.candidateId, ref.candidateId)))
    .orderBy(desc(candidateClaims.createdAt))
    .limit(120);
  const mine = await myReview(orgId, userId, ref, s.computedAt);
  let answers: NonNullable<ReviewForm["mine"]>["answers"] = {};
  if (mine) {
    const rows = await db
      .select({
        layer: matchReviewAnswers.layer,
        key: matchReviewAnswers.itemKey,
        answer: matchReviewAnswers.answer,
        reasonCode: matchReviewAnswers.reasonCode,
        claimId: matchReviewAnswers.citedClaimId,
      })
      .from(matchReviewAnswers)
      .where(and(eq(matchReviewAnswers.orgId, orgId), eq(matchReviewAnswers.reviewId, mine.id)));
    answers = Object.fromEntries(
      rows.map((r) => [
        `${r.layer}|${r.key}`,
        { answer: r.answer, reasonCode: r.reasonCode, claimId: r.claimId },
      ]),
    );
  }
  return {
    subjectKind: ref.subjectKind,
    subjectId: s.subjectId,
    subjectComputedAt: s.computedAt?.toISOString() ?? null,
    requisitionId: ref.requisitionId,
    candidateId: ref.candidateId,
    applicationId: s.applicationId,
    candidateLabel: s.candidateLabel,
    builtFrom: s.builtFrom,
    items: await (async () => {
      const { parseConfidenceFor } = await import("./confidence.server");
      const { withItemConfidence } = await import("@/lib/match-confidence");
      const parse = (await parseConfidenceFor(orgId, [ref.candidateId])).get(ref.candidateId);
      const overall = typeof s.snapshot["overall"] === "number" ? s.snapshot["overall"] : null;
      return withItemConfidence(buildFormItems(s.input), s.input, parse ?? null, overall);
    })(),
    claims: claims.map((c) => ({
      id: c.id,
      label: `${c.type}: ${c.value}`.slice(0, 120),
      passage: c.passage.slice(0, 300),
    })),
    mine: mine ? { reviewId: mine.id, verdict: mine.verdict, answers } : null,
  };
}

type Actor = { orgId: string; userId: string };

/**
 * Set (or clear) my verdict on one result. One live review per reviewer and
 * score version; a review of an older score version is marked stale.
 */
export async function recordVerdict(
  ctx: Actor,
  ref: SubjectRef,
  verdict: Verdict | null,
  opts: {
    evalRunId?: string | null;
    /** Leave the run's progress to the caller. */ quiet?: boolean;
  } = {},
): Promise<{ reviewId: string | null }> {
  const s = await loadSubject(ctx.orgId, ref);
  // In the workbench the run must be open and sample this result.
  let entry: "thumb" | "missing" | "workbench" | "spot_check" =
    ref.subjectKind === "unsurfaced" ? "missing" : "thumb";
  if (opts.evalRunId) {
    const { assertRunItem } = await import("./workbench.server");
    const stratum = await assertRunItem(ctx.orgId, opts.evalRunId, ref);
    entry = stratum === "spot_check" ? "spot_check" : "workbench";
  }
  // Earlier reviews of an older score of this subject no longer describe what is shown.
  await db
    .update(matchReviews)
    .set({ staleAt: new Date() })
    .where(
      and(
        eq(matchReviews.orgId, ctx.orgId),
        eq(matchReviews.reviewerUserId, ctx.userId),
        eq(matchReviews.requisitionId, ref.requisitionId),
        eq(matchReviews.candidateId, ref.candidateId),
        eq(matchReviews.subjectKind, ref.subjectKind),
        isNull(matchReviews.staleAt),
        s.computedAt
          ? or(
              isNull(matchReviews.subjectComputedAt),
              ne(matchReviews.subjectComputedAt, s.computedAt),
            )
          : sql`false`,
      ),
    );
  const mine = await myReview(ctx.orgId, ctx.userId, ref, s.computedAt);
  if (verdict === null) {
    if (mine)
      await db
        .delete(matchReviews)
        .where(and(eq(matchReviews.id, mine.id), eq(matchReviews.orgId, ctx.orgId)));
    return { reviewId: null };
  }
  if (mine) {
    await db
      .update(matchReviews)
      .set({
        verdict,
        ...(opts.evalRunId ? { evalRunId: opts.evalRunId } : {}),
        updatedAt: new Date(),
      })
      .where(and(eq(matchReviews.id, mine.id), eq(matchReviews.orgId, ctx.orgId)));
    if (opts.evalRunId && !opts.quiet) await afterRun(ctx.orgId, opts.evalRunId);
    return { reviewId: mine.id };
  }
  const [row] = await db
    .insert(matchReviews)
    .values({
      orgId: ctx.orgId,
      requisitionId: ref.requisitionId,
      candidateId: ref.candidateId,
      applicationId: s.applicationId,
      subjectKind: ref.subjectKind,
      subjectId: s.subjectId,
      subjectComputedAt: s.computedAt,
      snapshot: s.snapshot,
      entry,
      verdict,
      reviewerUserId: ctx.userId,
      evalRunId: opts.evalRunId ?? null,
    })
    .returning({ id: matchReviews.id });
  if (opts.evalRunId && !opts.quiet) await afterRun(ctx.orgId, opts.evalRunId);
  return { reviewId: row!.id };
}

/**
 * Save the answers of the "What's wrong?" form. Each answer must be one of the
 * choices of a question the server-built form asks; a cited CV line must be
 * this candidate's. Re-saving replaces my earlier answers on this review.
 */
export async function saveAnswers(
  ctx: Actor,
  ref: SubjectRef,
  data: {
    verdict: Verdict;
    answers: AnswerInput[];
    durationMs: number | null;
    /** What Aditi proposed, read by the caller from the stored chat message. */
    prefill?: AnswerInput[] | null;
    /** The workbench run this review is given in. */
    evalRunId?: string | null;
  },
): Promise<{ reviewId: string; saved: number; notCounted: number; contradicts: number }> {
  const form = await buildReviewForm(ctx.orgId, ctx.userId, ref);
  const byKey = new Map(form.items.map((i) => [`${i.layer}|${i.key}`, i]));
  const ownClaims = new Set(form.claims.map((c) => c.id));
  const seen = new Set<string>();
  for (const a of data.answers) {
    const k = `${a.layer}|${a.key}`;
    if (seen.has(k)) throw new Error("A question was answered twice.");
    seen.add(k);
    const problem = answerProblem(byKey.get(k), a);
    if (problem) throw new Error(problem);
  }
  const claimIds = [...new Set(data.answers.map((a) => a.claimId).filter(Boolean))] as string[];
  if (claimIds.length) {
    const ok = await db
      .select({ id: candidateClaims.id })
      .from(candidateClaims)
      .where(
        and(
          eq(candidateClaims.orgId, ctx.orgId),
          eq(candidateClaims.candidateId, ref.candidateId),
          inArray(candidateClaims.id, claimIds),
        ),
      );
    if (ok.length !== claimIds.length) throw new Error("A cited CV line is not this candidate's.");
  }
  const { reviewId } = await recordVerdict(ctx, ref, data.verdict, {
    evalRunId: data.evalRunId ?? null,
    quiet: true,
  });
  await db
    .update(matchReviews)
    .set({
      durationMs: data.durationMs,
      ...(data.prefill
        ? {
            prefill: data.prefill.map((p) => ({ layer: p.layer, key: p.key, answer: p.answer })),
          }
        : {}),
      updatedAt: new Date(),
    })
    .where(and(eq(matchReviews.id, reviewId!), eq(matchReviews.orgId, ctx.orgId)));
  let notCounted = 0;
  let contradicting = 0;
  const rows = data.answers.map((a) => {
    const item = byKey.get(`${a.layer}|${a.key}`)!;
    // Saying a requirement is missing against the AI's own verified CV line
    // weighs nothing until an admin upholds it (plan §8).
    const contradicts = contradictsEvidence(item, a.answer, ownClaims);
    const weight = contradicts
      ? 0
      : answerWeight({
          needsCitation: needsCitation(item, a.answer),
          cited: Boolean(a.claimId),
          durationMs: data.durationMs,
        });
    if (contradicts) contradicting++;
    else if (weight === 0) notCounted++;
    return {
      orgId: ctx.orgId,
      reviewId: reviewId!,
      candidateId: ref.candidateId,
      layer: a.layer,
      itemKey: a.key,
      answer: a.answer,
      aiValue: item.ai === null ? null : { value: item.ai, label: item.label },
      correctedValue: a.correctedValue ? { value: a.correctedValue.slice(0, 500) } : null,
      confidence:
        item.confidence === null || item.confidence === undefined
          ? null
          : item.confidence.toFixed(3),
      confidenceKind:
        item.confidence === null || item.confidence === undefined ? null : ("shown" as const),
      contradicts,
      citedClaimId: a.claimId ?? null,
      reasonCode: a.reasonCode ?? null,
      weight: weight.toFixed(2),
      note: a.note ? a.note.slice(0, 1000) : null,
    };
  });
  await db.transaction(async (tx) => {
    await tx
      .delete(matchReviewAnswers)
      .where(
        and(eq(matchReviewAnswers.orgId, ctx.orgId), eq(matchReviewAnswers.reviewId, reviewId!)),
      );
    if (rows.length) await tx.insert(matchReviewAnswers).values(rows);
  });
  if (data.evalRunId) await afterRun(ctx.orgId, data.evalRunId);
  return { reviewId: reviewId!, saved: rows.length, notCounted, contradicts: contradicting };
}

/** My live verdicts on a role's results, so the page can show the thumbs as set. */
export async function listMyVerdicts(orgId: string, userId: string, requisitionId: string) {
  return db
    .select({
      candidateId: matchReviews.candidateId,
      subjectKind: matchReviews.subjectKind,
      verdict: matchReviews.verdict,
      subjectComputedAt: matchReviews.subjectComputedAt,
    })
    .from(matchReviews)
    .where(
      and(
        eq(matchReviews.orgId, orgId),
        eq(matchReviews.reviewerUserId, userId),
        eq(matchReviews.requisitionId, requisitionId),
        inArray(matchReviews.entry, LIVE_ENTRIES),
        isNull(matchReviews.staleAt),
      ),
    )
    .orderBy(desc(matchReviews.updatedAt))
    .limit(2000);
}

const escapeLike = (s: string) =>
  s.split("\\").join("\\\\").split("%").join("\\%").split("_").join("\\_");

/**
 * "Missing someone?": pool CVs matching a name or skill that are not in the
 * role's pipeline, with their quick-scan position when they have one.
 */
export async function findUnsurfaced(orgId: string, requisitionId: string, query: string) {
  const q = `%${escapeLike(query.trim())}%`;
  const rows = await db
    .select({
      candidateId: candidates.id,
      name: candidates.fullName,
      experienceYears: candidates.experienceYears,
      location: candidates.location,
      poolRank: profileMatchScores.coarseRank,
      poolScore: profileMatchScores.overallScore,
    })
    .from(candidates)
    .leftJoin(
      profileMatchScores,
      and(
        eq(profileMatchScores.candidateId, candidates.id),
        eq(profileMatchScores.requisitionId, requisitionId),
        eq(profileMatchScores.orgId, orgId),
      ),
    )
    .leftJoin(
      applications,
      and(
        eq(applications.candidateId, candidates.id),
        eq(applications.requisitionId, requisitionId),
        eq(applications.orgId, orgId),
      ),
    )
    .where(
      and(
        eq(candidates.orgId, orgId),
        isNull(applications.id),
        or(
          ilike(candidates.fullName, q),
          sql`array_to_string(${candidates.skills}, ' ') ilike ${q}`,
        ),
      ),
    )
    .orderBy(candidates.fullName)
    .limit(10);
  return rows.map((r) => ({
    candidateId: r.candidateId,
    name: r.name ?? "Candidate",
    experienceYears: num(r.experienceYears),
    location: r.location,
    poolRank: r.poolRank,
    poolScore: r.poolScore,
  }));
}

/**
 * A hiring decision recorded as a verdict on the AI (an override on the
 * matching page, a shortlist decision). Never throws and never blocks the
 * decision it records.
 */
export async function recordDecisionReview(
  ctx: Actor,
  ref: SubjectRef,
  verdict: Verdict | null,
  decision: Record<string, unknown>,
): Promise<void> {
  try {
    if (verdict === null) return;
    const s = await loadSubject(ctx.orgId, ref);
    await db.insert(matchReviews).values({
      orgId: ctx.orgId,
      requisitionId: ref.requisitionId,
      candidateId: ref.candidateId,
      applicationId: s.applicationId,
      subjectKind: ref.subjectKind,
      subjectId: s.subjectId,
      subjectComputedAt: s.computedAt,
      snapshot: { ...s.snapshot, decision },
      entry: "decision",
      verdict,
      reviewerUserId: ctx.userId,
    });
  } catch (err) {
    log.warn("match_review.decision_failed", { error: err as Error });
  }
}

/**
 * Which result of this role a candidate is judged on, as the shortlist page
 * shows it: their pipeline score once scored, else the pool ranking, else they
 * were never shown (a missed CV).
 */
export async function subjectFor(
  orgId: string,
  requisitionId: string,
  candidateId: string,
): Promise<ReviewSubject> {
  const [scored] = await db
    .select({ id: matchScores.id })
    .from(matchScores)
    .innerJoin(
      applications,
      and(eq(applications.id, matchScores.applicationId), eq(applications.orgId, orgId)),
    )
    .where(
      and(
        eq(matchScores.orgId, orgId),
        eq(applications.requisitionId, requisitionId),
        eq(applications.candidateId, candidateId),
      ),
    )
    .limit(1);
  if (scored) return "pipeline_score";
  const [ranked] = await db
    .select({ id: profileMatchScores.id })
    .from(profileMatchScores)
    .where(
      and(
        eq(profileMatchScores.orgId, orgId),
        eq(profileMatchScores.requisitionId, requisitionId),
        eq(profileMatchScores.candidateId, candidateId),
      ),
    )
    .limit(1);
  return ranked ? "pool_rank" : "unsurfaced";
}

/**
 * Check answers Aditi proposes against the form the server builds for this
 * result: only its questions, only its choices and reasons, only this
 * candidate's CV lines. What does not fit is dropped with the reason, so the
 * draft the person sees can always be saved as it is.
 */
export async function draftReview(
  orgId: string,
  userId: string,
  ref: SubjectRef,
  proposed: AnswerInput[],
): Promise<{ draft: ReviewDraft; dropped: string[] }> {
  const form = await buildReviewForm(orgId, userId, ref);
  const byKey = new Map(form.items.map((i) => [`${i.layer}|${i.key}`, i]));
  const claimIds = new Set(form.claims.map((c) => c.id));
  const kept: AnswerInput[] = [];
  const dropped: string[] = [];
  const seen = new Set<string>();
  for (const a of proposed) {
    const k = `${a.layer}|${a.key}`;
    const problem = seen.has(k)
      ? "answered twice"
      : (answerProblem(byKey.get(k), a) ??
        (a.claimId && !claimIds.has(a.claimId) ? "that CV line is not this candidate's" : null));
    if (problem) {
      dropped.push(`${a.key}: ${problem}`);
      continue;
    }
    seen.add(k);
    kept.push({
      layer: a.layer,
      key: a.key,
      answer: a.answer,
      reasonCode: a.reasonCode ?? null,
      claimId: a.claimId ?? null,
    });
  }
  return {
    draft: {
      requisitionId: ref.requisitionId,
      candidateId: ref.candidateId,
      subjectKind: ref.subjectKind,
      candidateLabel: form.candidateLabel,
      answers: kept,
    },
    dropped,
  };
}

async function afterRun(orgId: string, runId: string) {
  const { afterRunAnswer } = await import("./workbench.server");
  await afterRunAnswer(orgId, runId);
}
