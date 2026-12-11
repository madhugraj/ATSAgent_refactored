/**
 * AI stub (d): the stub's fixture for each real feature schema passes that
 * schema, so §C stubbed flows exercise real validation paths. A schema the
 * builder cannot satisfy makes the stub return an error (never invalid data);
 * this test catches that early for the shared schemas. Schemas declared inside
 * a function (CV parse, JD comparison, claims, weight advice) are covered at
 * runtime by the same validate-or-refuse rule.
 */
import { describe, expect, test } from "bun:test";

process.env["SESSION_SECRET"] ??= "ai-stub-fixture-test-session-secret-0123456789";
process.env["DATABASE_URL"] ??= "postgres:///ai_stub_fixture_never_connected";

const { stubFixture } = await import("../packages/ai/src/server/ai-stub");
const schemas: Record<string, { safeParse: (v: unknown) => { success: boolean } }> = {
  ScoreAiSchema: (await import("../packages/matching/src/server/matching.server")).ScoreAiSchema,
  RequirementProfileSchema: (await import("../apps/web/src/lib/jd-requirements"))
    .RequirementProfileSchema,
  JudgeSchema: (await import("../apps/web/src/server/candidates/profile-match.server")).JudgeSchema,
  FormattedCvSchema: (await import("../apps/web/src/lib/cv-format")).FormattedCvSchema,
  PlanReviewSchema: (await import("../packages/db/src/server/json-types/interview-plan"))
    .PlanReviewSchema,
  ReasonVerdictSchema: (await import("../apps/web/src/lib/panel-changes.server"))
    .ReasonVerdictSchema,
};

describe("AI stub fixtures pass each shared feature schema", () => {
  for (const [name, schema] of Object.entries(schemas))
    test(name, () => {
      const f = stubFixture(schema as never);
      expect(f.ok).toBe(true);
      if (f.ok) expect(schema.safeParse(f.data).success).toBe(true);
    });
});

test("scoring under the stub is a mid-range happy path", () => {
  const f = stubFixture(schemas["ScoreAiSchema"] as never, "candidate_score");
  expect(f.ok && (f.data as { skills_score: number }).skills_score).toBe(70);
});
