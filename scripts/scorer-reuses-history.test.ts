import { describe, expect, mock, test } from "bun:test";

const prompts: string[] = [];
const modelHistory = [{ company: "Model Co", title: "Engineer", start: "2020", end: null }];
const realAi = await import("@ats/ai/server");
mock.module("@ats/ai/server", () => ({
  ...realAi,
  INJECTION_RULES: "",
  untrusted: (_tag: string, body: string) => body,
  aiJson: async (opts: { system: string }) => {
    prompts.push(opts.system);
    return {
      ok: true,
      data: {
        skills_score: 80,
        education_score: 70,
        matched_skills: [],
        missing_skills: [],
        transferable_skills: [],
        risk_flags: [],
        rationale: "",
        employment_history: modelHistory,
        skill_recency_years: 0,
        impact_score: 50,
        innovation_score: 20,
        impact_highlights: [],
        innovation_signals: [],
        impact_rationale: "",
        suspected_prompt_injection: false,
        experience_fit: "within",
        experience_fit_reason: "",
        direction_fit: "aligned",
        direction_fit_reason: "",
        additional_scores: [],
      },
    };
  },
}));

const { scoreCandidate, DEFAULT_WEIGHTS } = await import("../apps/web/src/lib/matching.server");
const { registerMatchServeHook } =
  await import("../packages/matching/src/server/match-shadow-hook");

const jd = {
  title: "QA Engineer",
  mustHave: ["Selenium"],
  goodToHave: [],
  responsibilities: null,
  education: null,
  experienceMin: 2,
  experienceMax: 6,
  jdText: null,
  constraints: null,
};
const base = {
  name: "A",
  skills: ["Selenium"],
  experienceYears: 4,
  resumeText: "QA engineer, Selenium.",
};

describe("scoreCandidate reuses parsed work history", () => {
  test("stored history: not requested from the model, used for career metrics", async () => {
    prompts.length = 0;
    const stored = [
      { company: "Stored Ltd", title: "QA Engineer", start: "2019-01", end: null },
      { company: "Older Inc", title: "Tester", start: "2016-01", end: "2018-12" },
    ];
    const r = await scoreCandidate({
      jd,
      candidate: { ...base, employmentHistory: stored },
      weights: DEFAULT_WEIGHTS,
      includeSocial: false,
    });
    expect(prompts[0]).not.toContain("every role as {company, title, start, end, level_hint}");
    expect(prompts[0]).toContain("already parsed");
    expect(r.career.metrics.employers).toBe(2);
  });

  test("no stored history: the model still extracts it", async () => {
    prompts.length = 0;
    const r = await scoreCandidate({
      jd,
      candidate: { ...base, employmentHistory: [] },
      weights: DEFAULT_WEIGHTS,
      includeSocial: false,
    });
    expect(prompts[0]).toContain("every role as {company, title, start, end, level_hint}");
    expect(r.career.metrics.employers).toBe(1);
  });

  test("matching-ml is sent the history the career score used", async () => {
    const sent: unknown[] = [];
    registerMatchServeHook((features) => {
      sent.push((features as { ai: { employmentHistory: unknown } }).ai.employmentHistory);
      return null;
    });
    try {
      for (const employmentHistory of [
        [
          { company: "Stored Ltd", title: "QA Engineer", start: "2019-01", end: null },
          { company: "Older Inc", title: "Tester", start: "2016-01", end: "2018-12" },
        ],
        [],
      ])
        await scoreCandidate({
          jd,
          candidate: { ...base, employmentHistory },
          weights: DEFAULT_WEIGHTS,
          includeSocial: false,
        });
    } finally {
      registerMatchServeHook(null);
    }
    expect(sent).toEqual([
      [
        { company: "Stored Ltd", title: "QA Engineer", start: "2019-01", end: "" },
        { company: "Older Inc", title: "Tester", start: "2016-01", end: "2018-12" },
      ],
      // Nothing on file: the model's extraction.
      [{ company: "Model Co", title: "Engineer", start: "2020", end: "" }],
    ]);
  });
});
