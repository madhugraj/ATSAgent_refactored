/**
 * Match reviews, phase 1, against the disposable database
 * (docs/match-evaluation-plan.md §4–§8):
 *  - the form is rebuilt on the server from the stored score;
 *  - only the form's questions and choices are saved; a cited CV line must be
 *    this candidate's; a correction without one is kept with weight 0;
 *  - one live review per reviewer and score version; a re-score makes it stale;
 *  - another organisation can't read or write a result;
 *  - hiring decisions are recorded as verdicts and never fail the decision;
 *  - nothing reaches training_feedback directly, even with consent on;
 *  - erasing the candidate erases the reviews.
 * Run: DATABASE_URL=postgres://…/atsagent_test SESSION_SECRET=… bun test scripts/match-review-db.test.ts
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";

const { db } = await import("@ats/db/server");
const {
  applications,
  candidateClaims,
  candidateCvVersions,
  candidates,
  matchReviewAnswers,
  matchReviews,
  matchScores,
  organizations,
  profileMatchScores,
  requisitions,
  trainingFeedback,
  trainingSettings,
  users,
} = await import("../apps/web/drizzle/schema");
const reviews = await import("../apps/web/src/server/match-eval/reviews.server");
const { textKey } = await import("../apps/web/src/lib/match-review");

const stamp = Date.now();
let orgId: string;
let otherOrg: string;
let userId: string;
let role: string;
let candId: string;
let otherCand: string;
let claimId: string;
let foreignClaim: string;
const me = () => ({ orgId, userId });
const pool = () => ({
  requisitionId: role,
  candidateId: candId,
  subjectKind: "pool_rank" as const,
});
const pipe = () => ({
  requisitionId: role,
  candidateId: candId,
  subjectKind: "pipeline_score" as const,
});

async function claimFor(org: string, candidate: string, value: string) {
  const [v] = await db
    .insert(candidateCvVersions)
    .values({
      orgId: org,
      candidateId: candidate,
      source: "upload",
      extractionStatus: "done",
    } as never)
    .returning({ id: candidateCvVersions.id });
  const [c] = await db
    .insert(candidateClaims)
    .values({
      orgId: org,
      candidateId: candidate,
      versionId: v!.id,
      claimType: "skill",
      normalisedValue: value.toLowerCase(),
      rawValue: value,
      evidenceStrength: "demonstrated",
      passage: `Ran services on ${value} with Helm`,
    })
    .returning({ id: candidateClaims.id });
  return c!.id;
}

beforeAll(async () => {
  const url = process.env.DATABASE_URL ?? "";
  if (!["127.0.0.1", "localhost", "::1"].includes(new URL(url).hostname))
    throw new Error("Refusing non-local database");
  userId = (
    await db
      .insert(users)
      .values({ email: `rev-${stamp}@test.local` })
      .returning({ id: users.id })
  )[0]!.id;
  const mkOrg = async (slug: string) =>
    (
      await db
        .insert(organizations)
        .values({ name: slug, slug, status: "active" })
        .returning({ id: organizations.id })
    )[0]!.id;
  orgId = await mkOrg(`rev-${stamp}`);
  otherOrg = await mkOrg(`rev-other-${stamp}`);
  role = (
    await db
      .insert(requisitions)
      .values({
        orgId,
        code: `REQ-R-${stamp}`,
        title: "Senior Backend Engineer",
        status: "approved",
        createdBy: userId,
      } as never)
      .returning({ id: requisitions.id })
  )[0]!.id;
});

afterAll(async () => {
  await db.delete(organizations).where(eq(organizations.id, orgId));
  await db.delete(organizations).where(eq(organizations.id, otherOrg));
  await db.delete(users).where(eq(users.id, userId));
});

beforeEach(async () => {
  await db.delete(candidates).where(eq(candidates.orgId, orgId));
  await db.delete(candidates).where(eq(candidates.orgId, otherOrg));
  await db.delete(trainingSettings).where(eq(trainingSettings.orgId, orgId));
  await db.delete(matchEvalRuns).where(eq(matchEvalRuns.orgId, orgId));
  const mk = async (org: string, name: string) =>
    (
      await db
        .insert(candidates)
        .values({
          orgId: org,
          fullName: name,
          email: `${name.replace(/ /g, "").toLowerCase()}-${stamp}@cand.local`,
          location: "Pune",
          experienceYears: "4",
        })
        .returning({ id: candidates.id })
    )[0]!.id;
  candId = await mk(orgId, "Candidate A");
  otherCand = await mk(orgId, "Candidate B");
  claimId = await claimFor(orgId, candId, "K8s");
  foreignClaim = await claimFor(orgId, otherCand, "Kubernetes");
  await db.insert(profileMatchScores).values({
    orgId,
    requisitionId: role,
    candidateId: candId,
    overallScore: 74,
    reviewStage: "judged",
    coarseRank: 12,
    requirements: [
      {
        requirement: "Kubernetes in production",
        kind: "must",
        verdict: "missing",
        strength: null,
        evidence: [],
        note: null,
      },
      {
        requirement: "PostgreSQL",
        kind: "nice",
        verdict: "met",
        strength: "listed",
        evidence: [{ claimId, versionId: claimId, passage: "PostgreSQL" }],
        note: null,
      },
    ],
  });
  const [app] = await db
    .insert(applications)
    .values({ orgId, requisitionId: role, candidateId: candId, stage: "shortlisted" } as never)
    .returning({ id: applications.id });
  await db.insert(matchScores).values({
    orgId,
    applicationId: app!.id,
    skillsScore: 62,
    experienceScore: 45,
    overallScore: 70,
    weights: { skills: 60, experience: 40, career: 0, impact: 0, education: 0, social: 0 },
    missingSkills: ["Kubernetes"],
    recommendation: "hold",
    model: "secret-model-name",
  });
});

const reqKey = `req:${textKey("Kubernetes in production")}`;

describe("match reviews", () => {
  test("the form is built from the stored score; weight-0 parts are left out", async () => {
    const poolForm = await reviews.buildReviewForm(orgId, userId, pool());
    expect(poolForm.items.map((i) => i.key)).toContain(reqKey);
    expect(poolForm.claims.map((c) => c.id)).toContain(claimId);
    const pipeForm = await reviews.buildReviewForm(orgId, userId, pipe());
    const keys = pipeForm.items.map((i) => i.key);
    expect(keys).toEqual(expect.arrayContaining(["dim:skills", "dim:experience"]));
    expect(keys).not.toContain("dim:social");
    expect(keys).toContain(`gap:${textKey("Kubernetes")}`);
    expect(JSON.stringify(pipeForm)).not.toContain("secret-model-name");
  });

  test("answers: fixed choices only, own CV lines only, uncited corrections weigh 0", async () => {
    await expect(
      reviews.saveAnswers(me(), pool(), {
        verdict: "down",
        durationMs: 60_000,
        answers: [{ layer: "scoring", key: "req:nope", answer: "met" }],
      }),
    ).rejects.toThrow("not part of this review");
    await expect(
      reviews.saveAnswers(me(), pool(), {
        verdict: "down",
        durationMs: 60_000,
        answers: [{ layer: "scoring", key: reqKey, answer: "met", claimId: foreignClaim }],
      }),
    ).rejects.toThrow("not this candidate's");
    const r = await reviews.saveAnswers(me(), pool(), {
      verdict: "down",
      durationMs: 60_000,
      answers: [
        { layer: "scoring", key: reqKey, answer: "met" },
        { layer: "retrieval", key: "belongs", answer: "yes" },
      ],
    });
    expect(r.notCounted).toBe(1);
    const again = await reviews.saveAnswers(me(), pool(), {
      verdict: "down",
      durationMs: 60_000,
      answers: [{ layer: "scoring", key: reqKey, answer: "met", claimId }],
    });
    expect(again.reviewId).toBe(r.reviewId);
    const rows = await db
      .select()
      .from(matchReviewAnswers)
      .where(eq(matchReviewAnswers.reviewId, r.reviewId));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.citedClaimId).toBe(claimId);
    expect(Number(rows[0]!.weight)).toBe(1);
  });

  test("thumbs: one live review per reviewer; clearing removes it; a re-score makes it stale", async () => {
    const up = await reviews.recordVerdict(me(), pool(), "up");
    const down = await reviews.recordVerdict(me(), pool(), "down");
    expect(down.reviewId).toBe(up.reviewId);
    expect((await reviews.listMyVerdicts(orgId, userId, role))[0]!.verdict).toBe("down");
    await reviews.recordVerdict(me(), pool(), null);
    expect(await reviews.listMyVerdicts(orgId, userId, role)).toHaveLength(0);

    const first = await reviews.recordVerdict(me(), pool(), "up");
    await db
      .update(profileMatchScores)
      .set({ computedAt: new Date(Date.now() + 60_000) })
      .where(eq(profileMatchScores.candidateId, candId));
    const second = await reviews.recordVerdict(me(), pool(), "up");
    expect(second.reviewId).not.toBe(first.reviewId);
    const [old] = await db.select().from(matchReviews).where(eq(matchReviews.id, first.reviewId!));
    expect(old!.staleAt).not.toBeNull();
  });

  test("another organisation can't read or review the result", async () => {
    await expect(reviews.buildReviewForm(otherOrg, userId, pool())).rejects.toThrow();
    await expect(
      reviews.recordVerdict({ orgId: otherOrg, userId }, pool(), "up"),
    ).rejects.toThrow();
  });

  test("a missed CV is reported with its quick-scan position", async () => {
    const found = await reviews.findUnsurfaced(orgId, role, "Candidate B");
    expect(found.map((f) => f.candidateId)).toEqual([otherCand]);
    // Candidate A is in the pipeline, so not offered as missed.
    expect((await reviews.findUnsurfaced(orgId, role, "Candidate A")).length).toBe(0);
    const ref = { requisitionId: role, candidateId: otherCand, subjectKind: "unsurfaced" as const };
    const form = await reviews.buildReviewForm(orgId, userId, ref);
    expect(form.items.find((i) => i.key === "belongs")!.reasonsFor.yes).toBeDefined();
    const r = await reviews.saveAnswers(me(), ref, {
      verdict: "down",
      durationMs: 30_000,
      answers: [{ layer: "retrieval", key: "belongs", answer: "yes", reasonCode: "glossary" }],
    });
    const [row] = await db.select().from(matchReviews).where(eq(matchReviews.id, r.reviewId));
    expect(row!.entry).toBe("missing");
  });

  test("decisions are recorded as verdicts and never throw", async () => {
    await reviews.recordDecisionReview(me(), pool(), "up", { kind: "shortlist" });
    await reviews.recordDecisionReview(
      me(),
      { requisitionId: role, candidateId: otherCand, subjectKind: "pool_rank" },
      "down",
      { kind: "shortlist" },
    ); // not ranked: logged, not thrown
    const rows = await db
      .select()
      .from(matchReviews)
      .where(and(eq(matchReviews.orgId, orgId), eq(matchReviews.entry, "decision")));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.verdict).toBe("up");
  });

  test("no training data is written directly, even with consent on", async () => {
    await db.insert(trainingSettings).values({ orgId, enabled: true });
    await reviews.saveAnswers(me(), pool(), {
      verdict: "down",
      durationMs: 60_000,
      answers: [{ layer: "rank", key: "rank", answer: "too_low" }],
    });
    await reviews.recordDecisionReview(me(), pool(), "down", { kind: "shortlist" });
    const fb = await db.select().from(trainingFeedback).where(eq(trainingFeedback.orgId, orgId));
    expect(fb).toHaveLength(0);
  });

  test("erasing the candidate erases their reviews", async () => {
    await reviews.saveAnswers(me(), pool(), {
      verdict: "down",
      durationMs: 60_000,
      answers: [{ layer: "rank", key: "rank", answer: "too_low" }],
    });
    await db.delete(candidates).where(eq(candidates.id, candId));
    expect(
      await db.select().from(matchReviews).where(eq(matchReviews.candidateId, candId)),
    ).toHaveLength(0);
    expect(
      await db.select().from(matchReviewAnswers).where(eq(matchReviewAnswers.candidateId, candId)),
    ).toHaveLength(0);
  });
});

describe("match reviews through Aditi", () => {
  const ctx = async (roles: ("recruiter" | "hiring_manager")[]) => {
    const { scopeFor } = await import("../apps/web/src/lib/copilot-scope");
    return { orgId, userId, memberId: null, scope: scopeFor(roles, false) };
  };
  const page = (id: string) => `/candidates/${id}`;
  const code = () => `REQ-R-${stamp}`;

  test("the judged result is the one the shortlist shows", async () => {
    expect(await reviews.subjectFor(orgId, role, candId)).toBe("pipeline_score");
    expect(await reviews.subjectFor(orgId, role, otherCand)).toBe("unsurfaced");
  });

  test("her answers are checked against the form; what does not fit is dropped", async () => {
    const gap = `gap:${textKey("Kubernetes")}`;
    const { draft, dropped } = await reviews.draftReview(orgId, userId, pipe(), [
      { layer: "scoring", key: gap, answer: "present", claimId },
      { layer: "scoring", key: "dim:social", answer: "too_low" },
      { layer: "scoring", key: "dim:skills", answer: "maybe" },
      { layer: "parse", key: "location", answer: "wrong", claimId: foreignClaim },
    ]);
    expect(draft.answers.map((a) => a.key)).toEqual([gap]);
    expect(dropped).toHaveLength(3);
  });

  test("the tools: form, proposal, quality — and nothing is saved by Aditi", async () => {
    const tools = await import("../apps/web/src/server/copilot/match-review-tools");
    const c = await ctx(["recruiter"]);
    const form = (await tools.matchReviewForm(c, {
      code: code(),
      candidatePage: page(candId),
    })) as { questions: { key: string }[]; cvLines: { id: string }[] };
    expect(form.questions.map((q) => q.key)).toContain("dim:experience");
    expect(form.cvLines.map((l) => l.id)).toContain(claimId);
    expect(JSON.stringify(form)).not.toContain("secret-model-name");

    const { draft } = await tools.proposeMatchReview(c, {
      code: code(),
      candidatePage: page(candId),
      answers: [
        { layer: "scoring", key: "dim:experience", answer: "too_low" },
        {
          layer: "scoring",
          key: `gap:${textKey("Kubernetes")}`,
          answer: "present",
          cvLineId: claimId,
        },
      ],
    });
    expect(draft?.answers).toHaveLength(2);
    const none = await db.select().from(matchReviews).where(eq(matchReviews.orgId, orgId));
    expect(none).toHaveLength(0);

    // The person checks and saves, changing one of her answers.
    await reviews.saveAnswers(me(), pipe(), {
      verdict: "down",
      durationMs: 20_000,
      prefill: draft!.answers,
      answers: [
        { layer: "scoring", key: "dim:experience", answer: "right" },
        { layer: "scoring", key: `gap:${textKey("Kubernetes")}`, answer: "present", claimId },
      ],
    });
    const q = (await tools.matchQuality(c, { code: code() })) as {
      reviews: number;
      down: number;
      aditi: { reviews: number; answersProposed: number; answersKept: number };
      topDisputed: { aiSaid: string | null; disputes: number }[];
    };
    expect(q.reviews).toBe(1);
    expect(q.down).toBe(1);
    expect(q.aditi).toEqual({ reviews: 1, answersProposed: 2, answersKept: 1 });
    expect(q.topDisputed).toEqual([expect.objectContaining({ aiSaid: "absent", disputes: 1 })]);
    const all = (await tools.matchQuality(c, {})) as { roles: { code: string; down: number }[] };
    expect(all.roles).toEqual([expect.objectContaining({ code: code(), down: 1 })]);
  });

  test("hiring managers are not offered the review tools", async () => {
    const { toolsFor } = await import("../apps/web/src/server/copilot/copilot.server");
    const names = (roles: ("recruiter" | "hiring_manager")[]) =>
      import("../apps/web/src/lib/copilot-scope").then(({ scopeFor }) =>
        toolsFor(scopeFor(roles, false)).map((t) => t.name),
      );
    expect(await names(["recruiter"])).toEqual(
      expect.arrayContaining(["match_quality", "match_review_form", "propose_match_review"]),
    );
    const hm = await names(["hiring_manager"]);
    for (const t of ["match_quality", "match_review_form", "propose_match_review"])
      expect(hm).not.toContain(t);
  });

  test("another organisation's role or candidate can't be reviewed through her", async () => {
    const tools = await import("../apps/web/src/server/copilot/match-review-tools");
    const c = { ...(await ctx(["recruiter"])), orgId: otherOrg };
    await expect(
      tools.matchReviewForm(c, { code: code(), candidatePage: page(candId) }),
    ).rejects.toThrow();
  });
});

describe("confidence v1 on stored results", () => {
  test("parse confidence is computed once, stored with its rule version", async () => {
    const conf = await import("../apps/web/src/server/match-eval/confidence.server");
    const first = await conf.parseConfidenceFor(orgId, [candId]);
    expect(first.get(candId)?.value).toBeGreaterThanOrEqual(0);
    const stored = await db
      .select({
        v: candidateCvVersions.parseConfidence,
        ver: candidateCvVersions.parseConfidenceVersion,
      })
      .from(candidateCvVersions)
      .where(eq(candidateCvVersions.candidateId, candId));
    expect(stored.some((r) => r.ver === "v1.1" && r.v !== null)).toBe(true);
  });

  test("both kinds of result get a confidence; another organisation gets none", async () => {
    const conf = await import("../apps/web/src/server/match-eval/confidence.server");
    const mine = await conf.matchConfidence(orgId, role, [candId]);
    expect(mine.get(candId)?.pipeline?.value).toBeGreaterThan(0);
    expect(mine.get(candId)?.pool?.value).toBeGreaterThan(0);
    expect(JSON.stringify(Object.fromEntries(mine))).not.toContain("secret-model-name");
    const theirs = await conf.matchConfidence(otherOrg, role, [candId]);
    expect(theirs.size).toBe(0);
  });

  test("review questions carry a confidence", async () => {
    const form = await reviews.buildReviewForm(orgId, userId, pool());
    expect(form.items.find((i) => i.key === reqKey)?.confidence).toBeCloseTo(0.72, 3);
  });
});

const wb = await import("../apps/web/src/server/match-eval/workbench.server");
const { matchEvalItems, matchEvalRuns } = await import("../apps/web/drizzle/schema");

describe("the evaluation workbench (phase 3)", () => {
  const neverShown = async () => {
    // Candidate B was scanned but never reviewed by the ranking: never shown.
    await db.insert(profileMatchScores).values({
      orgId,
      requisitionId: role,
      candidateId: otherCand,
      coarseRank: 40,
      reviewStage: "coarse",
    } as never);
  };

  test("a run samples the role by stratum, without the probe spends no AI", async () => {
    await neverShown();
    const { runId, existing } = await wb.startRun(me(), role, { probe: false });
    expect(existing).toBe(false);
    const items = await db
      .select()
      .from(matchEvalItems)
      .where(and(eq(matchEvalItems.orgId, orgId), eq(matchEvalItems.runId, runId)));
    const by = new Map(items.map((i) => [i.candidateId, i]));
    expect(by.get(candId)?.stratum).toBe("top");
    expect(by.get(candId)?.subjectKind).toBe("pipeline_score");
    expect(by.get(otherCand)?.stratum).toBe("never_shown");
    expect(by.get(otherCand)?.subjectKind).toBe("unsurfaced");
    const [run] = await db.select().from(matchEvalRuns).where(eq(matchEvalRuns.id, runId));
    expect(run?.probe?.judged).toBe(0);
    expect(run?.probe?.skipped).toContain("Not requested");
    // Starting again continues the open run.
    expect((await wb.startRun(me(), role, { probe: false })).existing).toBe(true);
  });

  test("a probe budget of 0 turns the probe off", async () => {
    await neverShown();
    await db.insert(trainingSettings).values({ orgId, probeBudget: 0 });
    const { runId } = await wb.startRun(me(), role, { probe: true });
    const [run] = await db.select().from(matchEvalRuns).where(eq(matchEvalRuns.id, runId));
    expect(run?.probe?.skipped).toContain("probe budget is 0");
  });

  test("reviews in a run: only its sample, tied to it, measured, then reported", async () => {
    await neverShown();
    const { runId } = await wb.startRun(me(), role, { probe: false });
    // The pool result is not in the sample (the pipeline score is): refused.
    await expect(reviews.recordVerdict(me(), pool(), "up", { evalRunId: runId })).rejects.toThrow(
      "not in this run",
    );
    await reviews.recordVerdict(me(), pipe(), "up", { evalRunId: runId });
    await reviews.saveAnswers(
      me(),
      { requisitionId: role, candidateId: otherCand, subjectKind: "unsurfaced" },
      {
        verdict: "down",
        durationMs: 20_000,
        evalRunId: runId,
        answers: [{ layer: "retrieval", key: "belongs", answer: "yes" }],
      },
    );
    const rows = await db
      .select({ entry: matchReviews.entry, run: matchReviews.evalRunId })
      .from(matchReviews)
      .where(eq(matchReviews.orgId, orgId));
    expect(rows.every((r) => r.run === runId && r.entry === "workbench")).toBe(true);

    const q = await wb.runQueue(me(), runId);
    expect(q.todo).toHaveLength(0);
    expect(q.done).toHaveLength(2);
    expect(q.measure.verdict).toMatchObject({ answers: 1, agreed: 1 });
    expect(q.measure.missed).toMatchObject({ checked: 1, belong: 1 });
    expect(q.stop).toBe("Every sampled result has been reviewed.");
    const [run] = await db.select().from(matchEvalRuns).where(eq(matchEvalRuns.id, runId));
    expect(run?.progress.length).toBe(2);

    await wb.completeRun(me(), runId);
    const report = await wb.runReport(orgId, runId);
    expect(report.run.status).toBe("done");
    expect(report.run.stopReason).toBe("Every sampled result has been reviewed.");
    expect(report.missedEstimate?.neverShown).toBe(1);
    expect(report.strata).toMatchObject({ top: 1, never_shown: 1 });
    // A finished run takes no more answers.
    await expect(reviews.recordVerdict(me(), pipe(), "down", { evalRunId: runId })).rejects.toThrow(
      "finished",
    );
  });

  test("another organisation can't open or answer in this organisation's run", async () => {
    await neverShown();
    const { runId } = await wb.startRun(me(), role, { probe: false });
    await expect(wb.loadRun(otherOrg, runId)).rejects.toThrow("does not exist");
    await expect(
      reviews.recordVerdict({ orgId: otherOrg, userId }, pipe(), "up", { evalRunId: runId }),
    ).rejects.toThrow();
  });

  test("erasing a candidate erases their run items", async () => {
    await neverShown();
    const { runId } = await wb.startRun(me(), role, { probe: false });
    await db.delete(candidates).where(eq(candidates.id, otherCand));
    const left = await db
      .select({ c: matchEvalItems.candidateId })
      .from(matchEvalItems)
      .where(eq(matchEvalItems.runId, runId));
    expect(left.map((l) => l.c)).not.toContain(otherCand);
  });
});

const fixes = await import("../apps/web/src/server/match-eval/fixes.server");
const { resetCaptureCache } = await import("@ats/ai/server");
const { matchFixProposals, matchReviewBatches, thesaurusLabels } =
  await import("../apps/web/drizzle/schema");

describe("fixes and review batches (phase 4)", () => {
  const admin = () => ({ orgId, userId, memberEmail: "admin@test.local" });
  const answerTwo = async () => {
    await reviews.saveAnswers(me(), pool(), {
      verdict: "down",
      durationMs: 60_000,
      answers: [
        { layer: "rank", key: "rank", answer: "too_low" },
        { layer: "scoring", key: reqKey, answer: "met", claimId },
      ],
    });
  };
  const feedback = () =>
    db.select().from(trainingFeedback).where(eq(trainingFeedback.orgId, orgId));

  beforeEach(async () => {
    await db.delete(matchReviewBatches).where(eq(matchReviewBatches.orgId, orgId));
    await db.delete(matchFixProposals).where(eq(matchFixProposals.orgId, orgId));
    await db.delete(trainingFeedback).where(eq(trainingFeedback.orgId, orgId));
    resetCaptureCache(orgId);
  });

  test("a batch gathers answers once; approval without consent copies nothing", async () => {
    await answerTwo();
    const id = await fixes.buildBatch(orgId);
    expect(id).not.toBeNull();
    expect(await fixes.buildBatch(orgId)).toBeNull();
    const list = await fixes.listBatches(orgId);
    expect(list.batches[0]).toMatchObject({ status: "ready", answers: 2 });
    expect(list.waiting).toBe(0);
    const r = await fixes.decideBatch(admin(), id!, "approve");
    expect(r).toEqual({ released: 0, trainingConsent: false });
    expect(await feedback()).toHaveLength(0);
    await expect(fixes.decideBatch(admin(), id!, "reject")).rejects.toThrow("decided already");
  });

  test("with consent, approval copies kept answers only; rejection copies none", async () => {
    await db.insert(trainingSettings).values({ orgId, enabled: true });
    resetCaptureCache(orgId);
    await answerTwo();
    const id = (await fixes.buildBatch(orgId))!;
    const detail = await fixes.batchDetail(orgId, id);
    const all = [...detail.flagged, ...detail.sample];
    expect(all).toHaveLength(2);
    const rank = all.find((a) => a.question.includes("rank"))!;
    await fixes.setExcluded(admin(), id, [rank.id], true);
    const r = await fixes.decideBatch(admin(), id, "approve");
    expect(r.released).toBe(1);
    const fb = await feedback();
    expect(fb).toHaveLength(1);
    expect(fb[0]).toMatchObject({ source: "match_review", label: "met", rating: 100 });
    expect(fb[0]!.candidateId).toBe(candId);
    // A decided batch can't be changed.
    await expect(fixes.setExcluded(admin(), id, [rank.id], false)).rejects.toThrow("decided");

    await reviews.recordVerdict(me(), pipe(), "up");
    await reviews.saveAnswers(me(), pipe(), {
      verdict: "down",
      durationMs: 60_000,
      answers: [{ layer: "rank", key: "rank", answer: "too_high" }],
    });
    const second = (await fixes.buildBatch(orgId))!;
    expect((await fixes.decideBatch(admin(), second, "reject")).released).toBe(0);
    expect(await feedback()).toHaveLength(1);
  });

  test("another organisation can't read or decide this organisation's batch", async () => {
    await answerTwo();
    const id = (await fixes.buildBatch(orgId))!;
    await expect(fixes.batchDetail(otherOrg, id)).rejects.toThrow("does not exist");
    await expect(fixes.decideBatch({ ...admin(), orgId: otherOrg }, id, "approve")).rejects.toThrow(
      "does not exist",
    );
  });

  test("a glossary proposal from two cited corrections; accepting adds the term, audited", async () => {
    // A second reviewer gives the same cited correction on the same requirement.
    const second = (
      await db
        .insert(users)
        .values({ email: `rev2-${stamp}@test.local` })
        .returning({ id: users.id })
    )[0]!.id;
    try {
      await answerTwo();
      await reviews.saveAnswers({ orgId, userId: second }, pool(), {
        verdict: "down",
        durationMs: 60_000,
        answers: [{ layer: "scoring", key: reqKey, answer: "met", claimId }],
      });
      expect(await fixes.refreshProposals(orgId)).toBeGreaterThan(0);
      const props = await fixes.listProposals(orgId);
      const g = props.find((p) => p.kind === "glossary_term")!;
      expect(g.detail).toEqual({ label: "Kubernetes in production", term: "K8s" });
      await fixes.decideProposal(admin(), g.id, "accept");
      const labels = await db
        .select({ text: thesaurusLabels.text, trust: thesaurusLabels.trust })
        .from(thesaurusLabels)
        .where(eq(thesaurusLabels.orgId, orgId));
      expect(labels.map((l) => l.text)).toEqual(expect.arrayContaining(["K8s"]));
      expect(labels.every((l) => l.trust === "approved")).toBe(true);
      await expect(fixes.decideProposal(admin(), g.id, "dismiss")).rejects.toThrow("decided");
      // A refresh keeps the decision.
      await fixes.refreshProposals(orgId);
      expect((await fixes.listProposals(orgId)).find((p) => p.id === g.id)?.status).toBe(
        "accepted",
      );
      await expect(
        fixes.decideProposal({ ...admin(), orgId: otherOrg }, g.id, "accept"),
      ).rejects.toThrow("does not exist");
    } finally {
      await db.delete(matchReviews).where(eq(matchReviews.reviewerUserId, second));
      await db.delete(users).where(eq(users.id, second));
    }
  });

  test("the sweep builds a batch only when the cadence says so", async () => {
    await answerTwo();
    await db.insert(trainingSettings).values({ orgId, reviewCheckCadence: "fortnightly" });
    const soon = await fixes.sweepOrg(orgId, new Date(Date.now() + 3 * 86_400_000));
    expect(soon.batch).toBeNull();
    const later = await fixes.sweepOrg(orgId, new Date(Date.now() + 15 * 86_400_000));
    expect(later.batch).not.toBeNull();
  });
});

const cal = await import("../apps/web/src/server/match-eval/calibration.server");
const { matchCalibrations, matchReviewAnswers: mra } = await import("../apps/web/drizzle/schema");

describe("calibration and trend (phase 5)", () => {
  test("answers keep the confidence shown; a layer is fitted only at 200 answers", async () => {
    await db.delete(matchCalibrations).where(eq(matchCalibrations.orgId, orgId));
    await reviews.saveAnswers(me(), pool(), {
      verdict: "down",
      durationMs: 60_000,
      answers: [{ layer: "scoring", key: reqKey, answer: "met", claimId }],
    });
    const [a] = await db.select({ c: mra.confidence }).from(mra).where(eq(mra.orgId, orgId));
    expect(Number(a!.c)).toBeCloseTo(0.72, 3);
    expect(await cal.fitCalibration(orgId)).toEqual([]);
    const t = await cal.matchTrend(orgId);
    expect(t.calibration.find((c) => c.layer === "scoring")).toMatchObject({
      calibrated: false,
      answers: 1,
      needed: 200,
    });
    expect(t.trend.at(-1)!.reviews).toBeGreaterThanOrEqual(1);
  });

  test("a stored calibration changes the confidence shown, and only for its organisation", async () => {
    const { CONFIDENCE_VERSION } = await import("../apps/web/src/lib/match-confidence");
    const { matchConfidence } = await import("../apps/web/src/server/match-eval/confidence.server");
    const before = (await matchConfidence(orgId, role, [candId])).get(candId)!.pool!;
    await db.insert(matchCalibrations).values({
      orgId,
      layer: "scoring",
      points: [{ x: 1, y: 0.11 }],
      answers: 250,
      version: CONFIDENCE_VERSION,
    });
    try {
      const after = (await matchConfidence(orgId, role, [candId])).get(candId)!.pool!;
      expect(before.calibrated).toBe(false);
      expect(after.calibrated).toBe(true);
      expect(after.scoring).toBe(0.11);
      expect(after.value).toBe(0.11);
      expect(await cal.calibrationsFor(otherOrg)).toEqual({});
    } finally {
      await db.delete(matchCalibrations).where(eq(matchCalibrations.orgId, orgId));
    }
  });
});

const rv = await import("../apps/web/src/server/match-eval/reviewers.server");
const { auditLog, matchEvalCases } = await import("../apps/web/drizzle/schema");

describe("follow-ups: rules, fairness, contradictions, regression set", () => {
  const admin = () => ({ orgId, userId, memberEmail: "admin@test.local" });
  const pgKey = `req:${textKey("PostgreSQL")}`;
  const proposal = async (kind: string, detail: Record<string, unknown>) =>
    (
      await db
        .insert(matchFixProposals)
        .values({
          orgId,
          kind,
          requisitionId: role,
          dedupeKey: `${kind}-${Math.random()}`,
          title: "t",
          status: "open",
          detail,
        } as never)
        .returning({ id: matchFixProposals.id })
    )[0]!.id;

  beforeEach(async () => {
    await db.delete(matchReviewBatches).where(eq(matchReviewBatches.orgId, orgId));
    await db.delete(matchFixProposals).where(eq(matchFixProposals.orgId, orgId));
    await db.delete(matchReviews).where(eq(matchReviews.orgId, orgId));
  });

  test("saying a cited requirement is missing weighs 0 until an admin upholds it, audited", async () => {
    await reviews.saveAnswers(me(), pool(), {
      verdict: "down",
      durationMs: 60_000,
      answers: [{ layer: "scoring", key: pgKey, answer: "missing" }],
    });
    const [a] = await db.select().from(mra).where(eq(mra.orgId, orgId));
    expect(a).toMatchObject({ contradicts: true, weight: "0.00" });
    const id = (await fixes.buildBatch(orgId))!;
    const d = await fixes.batchDetail(orgId, id);
    const flagged = d.flagged.find((x) => x.id === a!.id)!;
    expect(flagged.contradicts).toBe(true);
    await expect(
      fixes.resolveContradiction({ ...admin(), orgId: otherOrg }, id, a!.id, true),
    ).rejects.toThrow();
    expect((await fixes.listBatches(orgId)).batches[0]!.stats).toMatchObject({
      contradictions: 1,
      notCounted: 1,
      reviewers: 1,
    });
    await fixes.resolveContradiction(admin(), id, a!.id, true);
    // The summary is recounted; the answer stays in the flagged list.
    expect((await fixes.listBatches(orgId)).batches[0]!.stats).toMatchObject({
      contradictions: 0,
      notCounted: 0,
    });
    expect((await fixes.batchDetail(orgId, id)).flagged.map((x) => x.id)).toContain(a!.id);
    const [b] = await db.select().from(mra).where(eq(mra.id, a!.id));
    expect(Number(b!.weight)).toBe(1);
    expect(b!.contradictionResolvedAt).not.toBeNull();
    const audit = await db
      .select({ action: auditLog.action })
      .from(auditLog)
      .where(and(eq(auditLog.orgId, orgId), eq(auditLog.entityId, a!.id)));
    expect(audit.map((x) => x.action)).toContain("match_review.contradiction_upheld");
    // Approved, the correction joins the regression set, and the nightly run checks it.
    await fixes.decideBatch(admin(), id, "approve");
    const cases = await db.select().from(matchEvalCases).where(eq(matchEvalCases.orgId, orgId));
    expect(cases).toHaveLength(1);
    expect(cases[0]).toMatchObject({ expected: "missing", aiAtReview: "met" });
    const r = await rv.runRegression(orgId);
    expect(r).toMatchObject({ cases: 1, checked: 1, passing: 0 });
    expect((await rv.regressionHistory(otherOrg)).length).toBe(0);
  });

  test("accepting a requirement rule stores it on the role", async () => {
    const id = await proposal("requirement_rule", {
      requirement: "PostgreSQL",
      key: pgKey,
      rule: "strict",
    });
    await fixes.decideProposal(admin(), id, "accept");
    const [rq] = await db
      .select({ rules: requisitions.requirementRules })
      .from(requisitions)
      .where(eq(requisitions.id, role));
    expect(rq!.rules).toEqual([
      expect.objectContaining({ key: textKey("PostgreSQL"), rule: "strict", by: userId }),
    ]);
    const { rulesOf } = await import("../apps/web/src/server/candidates/profile-match.server");
    expect(rulesOf(rq!.rules).get(textKey("PostgreSQL"))).toBe("strict");
  });

  test("a reviewer's answer settles a watched CV field for that candidate only", async () => {
    const { fieldSettled } = await import("../apps/web/src/lib/match-confidence");
    const key = `${candId}|experience_years`;
    const checks = () => fixes.parseFieldChecks(orgId, [candId, otherCand], ["experience_years"]);
    expect((await checks()).get(key)).toBeUndefined();
    await reviews.saveAnswers(me(), pool(), {
      verdict: "down",
      durationMs: 60_000,
      answers: [{ layer: "parse", key: "experience_years", answer: "correct" }],
    });
    const c = await checks();
    expect(fieldSettled(c.get(key))).toBe(true);
    expect(c.has(`${otherCand}|experience_years`)).toBe(false);
    // Another organisation sees nothing of it.
    expect((await fixes.parseFieldChecks(otherOrg, [candId], ["experience_years"])).size).toBe(0);
  });

  test("a weight change is refused while the fairness check can't pass", async () => {
    const id = await proposal("weight_change", { lean: [{ dim: "skills", direction: "up" }] });
    await expect(fixes.decideProposal(admin(), id, "accept")).rejects.toThrow();
    const [p] = await db
      .select({ status: matchFixProposals.status })
      .from(matchFixProposals)
      .where(eq(matchFixProposals.id, id));
    expect(p!.status).toBe("open");
  });

  test("old answers get a reconstructed confidence; reviewer weights stay neutral without overlap", async () => {
    await reviews.saveAnswers(me(), pool(), {
      verdict: "down",
      durationMs: 60_000,
      answers: [{ layer: "scoring", key: reqKey, answer: "met", claimId }],
    });
    await db
      .update(mra)
      .set({ confidence: null, confidenceKind: null })
      .where(eq(mra.orgId, orgId));
    expect(await rv.backfillAnswerConfidence(orgId)).toBe(1);
    const [a] = await db.select().from(mra).where(eq(mra.orgId, orgId));
    expect(a!.confidenceKind).toBe("reconstructed");
    expect(Number(a!.confidence)).toBeCloseTo(0.72, 3);
    await rv.fitReviewerWeights(orgId);
    expect((await rv.reviewerWeightsOf(orgId)).get(userId) ?? 1).toBe(1);
  });
});
