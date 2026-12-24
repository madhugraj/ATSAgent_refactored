/**
 * Match reviews, phase 1 (docs/match-evaluation-plan.md §4–§7), without a
 * database: the form is built from this role's scoring (weight-0 parts left
 * out), answers are fixed choices, a correction that needs a CV line counts for
 * nothing without one, and every server function is gated, role-checked and
 * org-scoped. The database behaviour is in match-review-db.test.ts.
 *
 * Run: bun test scripts/match-review.test.ts
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import {
  answerProblem,
  answerWeight,
  buildFormItems,
  needsCitation,
  textKey,
  verdictFromOverride,
  verdictFromShortlist,
  type ReviewItem,
} from "../apps/web/src/lib/match-review";

const candidate = {
  experience_years: "4 years",
  current_employer: "Fintech Co.",
  location: "Pune",
  education: null,
  skills: "Go, Java, K8s",
};

describe("the review form is built from this JD and this CV", () => {
  test("pipeline score: only weighted parts, custom parts by label, missing skills as questions", () => {
    const items = buildFormItems({
      subjectKind: "pipeline_score",
      candidate,
      pipeline: {
        weights: { skills: 40, experience: 20, career: 15, impact: 15, education: 10, social: 0 },
        scores: { skills: 62, experience: 45, career: 70, impact: 55, education: 80, social: 0 },
        custom: [
          { key: "oss", label: "Open-source work", weight: 5, score: 40, evidence: "maintains x" },
          { key: "off", label: "Switched off", weight: 0, score: 0, evidence: "" },
        ],
        missingSkills: ["Kubernetes"],
      },
    });
    const keys = items.map((i) => i.key);
    expect(keys).toContain("dim:skills");
    expect(keys).not.toContain("dim:social");
    expect(keys).toContain("dim:custom:oss");
    expect(keys).not.toContain("dim:custom:off");
    expect(keys).toContain(`gap:${textKey("Kubernetes")}`);
    expect(items.filter((i) => i.layer === "parse").map((i) => i.key)).toEqual([
      "experience_years",
      "current_employer",
      "location",
      "education",
      "skills",
    ]);
    expect(items.find((i) => i.key === "education")!.ai).toBe("Not read");
    expect(items.at(-1)!.key).toBe("rank");
  });

  test("pool ranking: one Met / Partial / Missing row per requirement, with its citation", () => {
    const items = buildFormItems({
      subjectKind: "pool_rank",
      candidate,
      pool: {
        requirements: [
          {
            requirement: "Kubernetes in production",
            kind: "must",
            verdict: "missing",
            evidence: [],
          },
          {
            requirement: "PostgreSQL",
            kind: "nice",
            verdict: "met",
            evidence: [{ passage: "Java services on PostgreSQL" }],
          },
        ],
      },
    });
    const reqs = items.filter((i) => i.key.startsWith("req:"));
    expect(reqs).toHaveLength(2);
    expect(reqs[0]!.ai).toBe("missing");
    expect(reqs[0]!.detail).toContain("Must-have");
    expect(reqs[1]!.detail).toContain("PostgreSQL");
    expect(reqs[0]!.options.map((o) => o.value)).toEqual(["met", "partial", "missing"]);
  });

  test("a CV never shown asks why it was missed; a shown CV asks why it shouldn't be there", () => {
    const missed = buildFormItems({ subjectKind: "unsurfaced", candidate });
    const belongs = missed.find((i) => i.key === "belongs")!;
    expect(Object.keys(belongs.reasonsFor)).toEqual(["yes"]);
    expect(belongs.reasonsFor.yes!.map((r) => r.key)).toContain("glossary");
    expect(missed.some((i) => i.layer === "scoring")).toBe(false);
    const shown = buildFormItems({
      subjectKind: "pool_rank",
      candidate,
      pool: { requirements: [] },
    });
    expect(Object.keys(shown.find((i) => i.key === "belongs")!.reasonsFor)).toEqual(["no"]);
  });

  test("requirement keys are stable across case and spacing", () => {
    expect(textKey("System design  at scale")).toBe(textKey("system design at scale"));
    expect(textKey("Go")).not.toBe(textKey("Java"));
  });
});

describe("fixed answers", () => {
  const req: ReviewItem = buildFormItems({
    subjectKind: "pool_rank",
    candidate,
    pool: {
      requirements: [{ requirement: "Kubernetes", kind: "must", verdict: "missing", evidence: [] }],
    },
  }).find((i) => i.key.startsWith("req:"))!;
  const belongs = buildFormItems({
    subjectKind: "pool_rank",
    candidate,
    pool: { requirements: [] },
  }).find((i) => i.key === "belongs")!;

  test("only the form's questions and choices are accepted", () => {
    expect(
      answerProblem(undefined, { layer: "scoring", key: "req:x", answer: "met" }),
    ).toBeTruthy();
    expect(answerProblem(req, { layer: "parse", key: req.key, answer: "met" })).toBeTruthy();
    expect(answerProblem(req, { layer: "scoring", key: req.key, answer: "great" })).toBeTruthy();
    expect(answerProblem(req, { layer: "scoring", key: req.key, answer: "met" })).toBeNull();
  });
  test("a reason must fit the answer", () => {
    const no = { layer: "retrieval" as const, key: "belongs", answer: "no" };
    expect(answerProblem(belongs, { ...no, reasonCode: "wrong_level" })).toBeNull();
    expect(answerProblem(belongs, { ...no, reasonCode: "glossary" })).toBeTruthy();
    expect(
      answerProblem(belongs, { ...no, answer: "yes", reasonCode: "wrong_level" }),
    ).toBeTruthy();
  });
  test("a correction to met needs a CV line; agreeing with the AI does not", () => {
    expect(needsCitation(req, "met")).toBe(true);
    expect(needsCitation(req, "missing")).toBe(false);
  });
  test("weights: no citation → 0, rushed → 0.5, else 1", () => {
    expect(answerWeight({ needsCitation: true, cited: false, durationMs: 60_000 })).toBe(0);
    expect(answerWeight({ needsCitation: true, cited: true, durationMs: 2_000 })).toBe(0.5);
    expect(answerWeight({ needsCitation: false, cited: false, durationMs: null })).toBe(1);
  });
  test("hiring decisions read as verdicts on the AI", () => {
    expect(verdictFromOverride("select", "select")).toBe("up");
    expect(verdictFromOverride("select", "reject")).toBe("down");
    expect(verdictFromShortlist("shortlisted")).toBe("up");
    expect(verdictFromShortlist("rejected")).toBe("down");
    expect(verdictFromShortlist("held")).toBeNull();
  });
});

describe("server functions and storage", () => {
  const fns = readFileSync("apps/web/src/lib/match-review.functions.ts", "utf8");
  const server = readFileSync("apps/web/src/server/match-eval/reviews.server.ts", "utf8");

  test("every function is gated on matching.pool, a reviewer role and the requisition's org", () => {
    const n = fns.match(/createServerFn\(/g)?.length ?? 0;
    expect(n).toBe(6);
    expect(
      fns.match(/\.middleware\(\[requireOrg, requireCapability\("matching\.pool"\)\]\)/g)?.length,
    ).toBe(n);
    // Every review function checks the reviewer role; confidence is for anyone on the page.
    expect(fns.match(/await guard\(context, data\.requisitionId\)/g)?.length).toBe(n - 1);
    expect(fns).toMatch(
      /getMatchConfidence[\s\S]*assertRequisitionInOrg\(data\.requisitionId, context\.orgId\)/,
    );
    expect(fns).toContain('const REVIEWERS: AppRole[] = ["recruiter", "hr_head", "president_cbo"]');
    expect(fns).not.toContain("hiring_manager");
    expect(fns).toContain("assertRequisitionInOrg(requisitionId, context.orgId)");
  });

  test("the module is registered for the capability sweep", () => {
    expect(readFileSync("packages/kernel/src/shared/capabilities.ts", "utf8")).toContain(
      '"match-review.functions.ts": "matching.pool"',
    );
  });

  test("every table read or written carries the organisation predicate", () => {
    for (const t of [
      "candidates",
      "requisitions",
      "jobDescriptions",
      "matchScores",
      "applications",
      "profileMatchScores",
      "matchReviews",
      "matchReviewAnswers",
      "candidateClaims",
    ])
      expect(server).toContain(`eq(${t}.orgId, `);
    // Claims cited by the reviewer must be this candidate's, in this organisation.
    expect(server).toContain("eq(candidateClaims.candidateId, ref.candidateId)");
  });

  test("no model or vendor field reaches the snapshot or the wire", () => {
    expect(server).not.toMatch(/matchScores\.model\b/);
    expect(fns).not.toMatch(/\bmodel\b/);
  });

  test("reviews never move a candidate and never write training data directly", () => {
    expect(server).not.toMatch(/update\(applications\)|insert\(applications\)/);
    expect(server).not.toContain("captureFeedback");
    const shortlist = readFileSync("apps/web/src/lib/shortlist.server.ts", "utf8");
    expect(shortlist).not.toContain("captureFeedback");
    expect(shortlist).toContain("recordDecisionReview(");
    expect(readFileSync("apps/web/src/lib/matching.functions.ts", "utf8")).toContain(
      "recordDecisionReview(",
    );
  });

  test("the migration enables row-level security on both tables", () => {
    const sql = readFileSync("packages/db/drizzle/pg-migrations/0145_match_reviews.sql", "utf8");
    for (const t of ["match_reviews", "match_review_answers"]) {
      expect(sql).toContain(`alter table ${t} enable row level security;`);
      expect(sql).toContain(`create policy tenant_isolation on ${t}`);
    }
  });
});

describe("match reviews through Aditi (plan §7.4)", async () => {
  const { isDispute } = await import("../apps/web/src/lib/match-review");
  const { summariseQuality } = await import("../apps/web/src/server/match-eval/quality.server");
  const { candidateFromPage, shortlistTargets } =
    await import("../apps/web/src/server/copilot/match-review-tools");

  test("a dispute is an answer that disagrees with the AI", () => {
    expect(isDispute("parse", "location", "wrong", "Pune")).toBe(true);
    expect(isDispute("parse", "location", "correct", "Pune")).toBe(false);
    expect(isDispute("retrieval", "belongs", "no", "Shown")).toBe(true);
    expect(isDispute("retrieval", "belongs", "yes", "Not shown")).toBe(true);
    expect(isDispute("retrieval", "belongs", "yes", "Shown")).toBe(false);
    expect(isDispute("scoring", "req:abc", "met", "missing")).toBe(true);
    expect(isDispute("scoring", "req:abc", "missing", "missing")).toBe(false);
    expect(isDispute("scoring", "gap:abc", "present", "absent")).toBe(true);
    expect(isDispute("scoring", "dim:skills", "right", "70")).toBe(false);
    expect(isDispute("rank", "rank", "too_high", null)).toBe(true);
  });

  test("the summary counts disputes, missed CVs, uncounted answers and Aditi's kept answers", () => {
    const q = summariseQuality(
      [
        {
          id: "r1",
          verdict: "down",
          entry: "thumb",
          reviewerUserId: "u1",
          prefill: [
            { layer: "scoring", key: "req:k8s", answer: "met" },
            { layer: "rank", key: "rank", answer: "too_high" },
          ],
        },
        { id: "r2", verdict: "down", entry: "missing", reviewerUserId: "u2", prefill: null },
        { id: "r3", verdict: "up", entry: "decision", reviewerUserId: null, prefill: null },
      ],
      [
        {
          reviewId: "r1",
          layer: "scoring",
          key: "req:k8s",
          answer: "met",
          ai: { value: "missing", label: "Kubernetes" },
          weight: "0.00",
          reasonCode: null,
        },
        {
          reviewId: "r1",
          layer: "rank",
          key: "rank",
          answer: "right",
          ai: null,
          weight: "1.00",
          reasonCode: null,
        },
        {
          reviewId: "r2",
          layer: "retrieval",
          key: "belongs",
          answer: "yes",
          ai: { value: "Not shown", label: "Should it be shown?" },
          weight: "0.50",
          reasonCode: "glossary",
        },
      ],
    );
    expect(q).toMatchObject({ reviews: 3, up: 1, down: 2, reviewers: 2, notCounted: 1, rushed: 1 });
    expect(q.bySource).toEqual({ thumbs: 1, decisions: 1, missedReports: 1, viaAditi: 1 });
    expect(q.topDisputed[0]).toEqual({
      question: "Kubernetes",
      aiSaid: "missing",
      disputes: 1,
      notCounted: 1,
    });
    expect(q.missed).toEqual({
      reported: 1,
      reasons: [{ reason: "A term wasn't recognised", count: 1 }],
    });
    expect(q.aditi).toEqual({ reviews: 1, answersProposed: 2, answersKept: 1 });
  });

  test("candidates are named by the page path a tool returned; shortlist rows become targets", () => {
    const id = "0f8e2d6a-1111-4222-8333-944455556666";
    const req = "aa8e2d6a-1111-4222-8333-944455556666";
    expect(candidateFromPage(`/candidates/${id}`)).toBe(id);
    expect(candidateFromPage("Candidate A")).toBeNull();
    expect(
      shortlistTargets({
        ranked: true,
        page: `/requisitions/${req}`,
        candidates: [
          { name: "A", page: `/candidates/${id}`, scoreSource: "pipeline" },
          { name: "B", page: "nope", scoreSource: "pool_ranking" },
        ],
      }),
    ).toEqual([{ requisitionId: req, candidateId: id, subjectKind: "pipeline_score", label: "A" }]);
    expect(shortlistTargets({ ranked: false })).toEqual([]);
  });

  test("Aditi only proposes: her tools never write a review, and the saved draft is read server-side", () => {
    const tools = readFileSync("apps/web/src/server/copilot/match-review-tools.ts", "utf8");
    expect(tools).not.toMatch(/\.insert\(|\.update\(|\.delete\(|saveAnswers|recordVerdict/);
    const fns = readFileSync("apps/web/src/lib/match-review.functions.ts", "utf8");
    expect(fns).toContain("eq(copilotMessages.userId, context.userId)");
    expect(fns).toContain("eq(copilotMessages.orgId, context.orgId)");
    const copilot = readFileSync("apps/web/src/server/copilot/copilot.server.ts", "utf8");
    for (const name of ["match_quality", "match_review_form", "propose_match_review"])
      expect(copilot).toMatch(
        new RegExp(`name: "${name}",[\\s\\S]{0,1600}?allowed: canReviewMatching`),
      );
  });
});

describe("workbench server functions (phase 3)", () => {
  const src = readFileSync("apps/web/src/lib/match-eval.functions.ts", "utf8");
  test("every function needs matching.shortlist and a reviewer role; the budget is owner-only and audited", () => {
    const n = src.match(/createServerFn\(/g)?.length ?? 0;
    expect(n).toBe(17);
    // Two owner-only setters; every other function needs the capability and a role check.
    expect(
      src.match(/\.middleware\(\[requireOrg, requireCapability\("matching\.shortlist"\)\]\)/g)
        ?.length,
    ).toBe(15);
    expect(
      src.match(/\.middleware\(\[requireOrgOwner, requireCapability\("matching\.shortlist"\)\]\)/g)
        ?.length,
    ).toBe(2);
    expect(
      (src.match(/await reviewer\(context\)/g)?.length ?? 0) +
        (src.match(/await decider\(context\)/g)?.length ?? 0),
    ).toBe(15);
    expect(src).toContain('const DECIDERS: AppRole[] = ["hr_head", "president_cbo"]');
    for (const a of ["match_eval.review_cadence_changed", "match_review_batch.check_now"])
      expect(src).toContain(a);
    const fx = readFileSync("apps/web/src/server/match-eval/fixes.server.ts", "utf8");
    for (const a of ["`match_review_batch.${decision}`", "`match_fix.${decision}`"])
      expect(fx).toContain(a);
    expect(src).toContain(
      '.middleware([requireOrgOwner, requireCapability("matching.shortlist")])',
    );
    expect(src).toContain('action: "match_eval.probe_budget_changed"');
    expect(src).toContain("assertRequisitionInOrg(data.requisitionId, context.orgId)");
    expect(src).not.toContain("hiring_manager");
  });

  test("the probe goes through the gateway as its own metered feature", () => {
    expect(readFileSync("packages/ai/src/server/ai-usage.ts", "utf8")).toContain(
      '"match_eval_probe"',
    );
    const pm = readFileSync("apps/web/src/server/candidates/profile-match.server.ts", "utf8");
    expect(pm).toContain('"match_eval_probe",');
    expect(readFileSync("apps/web/src/server/match-eval/workbench.server.ts", "utf8")).toContain(
      "spendCapRefusal",
    );
  });
});
