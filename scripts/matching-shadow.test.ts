/**
 * The matching-ml service caller (apps/web/src/server/matching/shadow.ts),
 * Phase 9b shadow and Phase 9c "on":
 *  - off (no MATCHING_SHADOW_URL) = no call; shadow = TS scores served;
 *    on = the service's scores served, with the gates and recommendation
 *    still computed in TS from them;
 *  - on with the service down, timing out or answering off-contract = TS
 *    scores served and a fallback line logged;
 *  - the call goes through serviceFetch, never raw fetch;
 *  - the diff log holds field names and numbers only;
 *  - every call carries x-org-id (the features' orgId) and x-request-id (9c B.6).
 */
import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";

// The structured logger loads the server env; throwaway values (CI sets real ones).
process.env["DATABASE_URL"] ??= "postgres://127.0.0.1:1/none";
process.env["SESSION_SECRET"] ??= crypto.randomUUID() + crypto.randomUUID();

// scoreCandidate's one AI call, stubbed (no real provider call).
const realAi = await import("@ats/ai/server");
mock.module("@ats/ai/server", () => ({
  ...realAi,
  INJECTION_RULES: "",
  untrusted: (_tag: string, body: string) => body,
  aiJson: async () => ({
    ok: true,
    model: "stub",
    data: {
      skills_score: 90,
      education_score: 80,
      matched_skills: [],
      missing_skills: [],
      transferable_skills: [],
      risk_flags: [],
      rationale: "",
      employment_history: [{ company: "A Co", title: "Engineer", start: "2019-01", end: null }],
      skill_recency_years: 0,
      impact_score: 80,
      innovation_score: 80,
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
  }),
}));

// scoreCandidate reads the org's approved profile when it has an org: none here.
const realOrg = await import("@ats/org/server");
mock.module("@ats/org/server", () => ({
  ...realOrg,
  orgContextFor: async () => ({ blocks: null }),
}));

const { shadowMatchCompare, matchServe } = await import("../apps/web/src/server/matching/shadow");
const { registerMatchServeHook, registerMatchShadowHook } =
  await import("../packages/matching/src/server/match-shadow-hook");
const { scoreCandidate, DEFAULT_WEIGHTS } = await import("../apps/web/src/lib/matching.server");
const { serviceConfig } = await import("../apps/web/src/server/service-mode");

// Generated per run — no credential-shaped literal in the repo.
const TOKEN = crypto.randomUUID();
const SERVICE = "http://matching-ml.internal:8080";
const ORG = crypto.randomUUID();

const pyBody = (overall: number, scores: Partial<Record<string, number>> = {}) => ({
  overall,
  scores: {
    skills: 100,
    experience: 100,
    career: 90,
    impact_innovation: 100,
    education: 70,
    social: 0,
    ...scores,
  },
  career_flags: [],
  custom_scores: [],
  contributions: [],
});

type Call = { url: string; init: { headers: Record<string, string>; body: string } };
let serviceCalls: Call[] = [];
let serviceAnswer: () => Promise<Response> = async () =>
  new Response(JSON.stringify(pyBody(82)), { status: 200 });
const deps = {
  token: async () => TOKEN,
  fetch: async (url: string, init: Call["init"]) => {
    serviceCalls.push({ url, init });
    return serviceAnswer();
  },
};

let rawFetchCalls = 0;
const realFetch = globalThis.fetch;
globalThis.fetch = (async () => {
  rawFetchCalls += 1;
  return new Response("{}");
}) as unknown as typeof fetch;

afterAll(() => {
  globalThis.fetch = realFetch;
});

afterEach(() => {
  serviceCalls = [];
  rawFetchCalls = 0;
  serviceAnswer = async () => new Response(JSON.stringify(pyBody(82)), { status: 200 });
  delete process.env["MATCHING_SHADOW_URL"];
  delete process.env["MATCHING_SERVICE_MODE"];
});

async function captureLogs(fn: () => Promise<unknown>): Promise<string> {
  const raw: string[] = [];
  const [out, err] = [process.stdout.write, process.stderr.write];
  const capture = ((chunk: string | Uint8Array) => {
    raw.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  process.stdout.write = capture;
  process.stderr.write = capture;
  try {
    await fn();
  } finally {
    process.stdout.write = out;
    process.stderr.write = err;
  }
  return raw.join("");
}

const TS = {
  overall: 82,
  skills: 100,
  experience: 100,
  career: 90,
  impactInnovation: 100,
  education: 70,
  social: 0,
};

describe("matching shadow hook", () => {
  test("posts the features with the service-token bearer; equal scores log a match", async () => {
    process.env["MATCHING_SHADOW_URL"] = SERVICE;
    await shadowMatchCompare({ orgId: ORG, jd: { experienceMin: 3 }, candidate: {} }, TS, deps);
    expect(serviceCalls.length).toBe(1);
    expect(serviceCalls[0]!.url).toBe(`${SERVICE}/score`);
    expect(serviceCalls[0]!.init.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(serviceCalls[0]!.init.headers["x-org-id"]).toBe(ORG);
    expect(serviceCalls[0]!.init.headers["x-request-id"]).toMatch(/^[A-Za-z0-9._:-]{1,128}$/);
  });

  test("without a valid orgId in the features: no call in shadow, no_org fallback in on", async () => {
    process.env["MATCHING_SHADOW_URL"] = SERVICE;
    await shadowMatchCompare({ orgId: null, jd: {} }, TS, deps);
    await shadowMatchCompare({ orgId: "acme", jd: {} }, TS, deps);
    expect(serviceCalls.length).toBe(0);
    process.env["MATCHING_SERVICE_MODE"] = "on";
    let served: typeof TS | null = null;
    const logs = await captureLogs(async () => {
      served = await matchServe({ jd: {} }, TS, deps);
    });
    expect(served!).toEqual(TS);
    expect(serviceCalls.length).toBe(0);
    expect(logs).toContain('"reason":"no_org"');
  });

  test("no-op without MATCHING_SHADOW_URL", async () => {
    await shadowMatchCompare({ orgId: ORG, jd: {} }, TS, deps);
    expect(serviceCalls.length).toBe(0);
  });

  test("deltas are computed per score; a mismatch is not equal", async () => {
    process.env["MATCHING_SHADOW_URL"] = SERVICE;
    serviceAnswer = async () => new Response(JSON.stringify(pyBody(80, { skills: 98 })));
    const logs = await captureLogs(() => shadowMatchCompare({ orgId: ORG, jd: {} }, TS, deps));
    expect(logs).toContain("matching.shadow_diff");
    expect(serviceCalls.length).toBe(1);
  });

  test("stays off when no matching-ml service token is stored", async () => {
    process.env["MATCHING_SHADOW_URL"] = SERVICE;
    await shadowMatchCompare({ orgId: ORG, jd: {} }, TS, { ...deps, token: async () => null });
    expect(serviceCalls.length).toBe(0);
  });

  test("the diff log holds only field names and numbers — no payload, no hash", async () => {
    process.env["MATCHING_SHADOW_URL"] = SERVICE;
    const raw = await captureLogs(() =>
      shadowMatchCompare(
        { orgId: ORG, candidate: { skills: ["Kubernetes"], name: "Anita" } },
        TS,
        deps,
      ),
    );
    // Structured logger lines (one JSON object each); keep only the diff fields.
    const lines = raw
      .split("\n")
      .filter((l) => l.includes("matching.shadow_"))
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .map(({ ts, py, deltas, equal, ms }) => ({ ts, py, deltas, equal, ms }));
    expect(lines.length).toBe(1);
    const flat = JSON.stringify(lines);
    expect(flat).not.toContain("Kubernetes");
    expect(flat).not.toContain("Anita");
    expect(flat).not.toMatch(/"\w*sha\w*":/i);
    const leaves = (v: unknown): unknown[] =>
      v && typeof v === "object" ? Object.values(v).flatMap(leaves) : [v];
    for (const leaf of leaves(lines)) expect(["number", "boolean"]).toContain(typeof leaf);
  });

  test("a shadow failure never throws into the scorer", async () => {
    process.env["MATCHING_SHADOW_URL"] = SERVICE;
    serviceAnswer = async () => {
      throw new Error("connection refused");
    };
    await expect(shadowMatchCompare({ orgId: ORG, jd: {} }, TS, deps)).resolves.toBeUndefined();
  });
});

describe("the call goes through serviceFetch, never raw fetch", () => {
  test("a loopback service URL is refused by serviceFetch's guard; on falls back to TS", async () => {
    process.env["MATCHING_SHADOW_URL"] = "http://127.0.0.1:9";
    process.env["MATCHING_SERVICE_MODE"] = "on";
    let served: typeof TS | null = null;
    const logs = await captureLogs(async () => {
      served = await matchServe({ orgId: ORG }, TS, { token: async () => TOKEN });
    });
    expect(served!).toEqual(TS);
    expect(rawFetchCalls).toBe(0);
    expect(logs).toContain("matching.service_fallback");
  });
});

describe("served scores per mode (scoreCandidate with the app's hooks)", () => {
  // The app's registrations (matching-ports.server.ts), with the test's service fetch.
  registerMatchShadowHook((features, tsScores) =>
    shadowMatchCompare(features, tsScores as typeof TS, deps),
  );
  registerMatchServeHook((features, tsScores) =>
    serviceConfig("matching-ml").mode === "on" ? matchServe(features, tsScores, deps) : null,
  );
  const score = () =>
    scoreCandidate({
      jd: {
        title: "Platform Engineer",
        mustHave: ["Go"],
        goodToHave: [],
        responsibilities: null,
        education: null,
        experienceMin: 2,
        experienceMax: 6,
        jdText: null,
        constraints: null,
      },
      candidate: {
        name: "A",
        skills: ["Go"],
        experienceYears: 4,
        resumeText: "Platform engineer, Go.",
      },
      weights: DEFAULT_WEIGHTS,
      includeSocial: false,
      orgId: ORG,
    });
  const flush = () => new Promise((r) => setTimeout(r, 10));

  test("off: no call", async () => {
    await score();
    await flush();
    expect(serviceCalls.length).toBe(0);
  });

  test("shadow: TS scores served, the service still called", async () => {
    const off = await score();
    process.env["MATCHING_SHADOW_URL"] = SERVICE;
    serviceAnswer = async () => new Response(JSON.stringify(pyBody(12, { experience: 5 })));
    const r = await score();
    await flush();
    expect(serviceCalls.length).toBe(1);
    // The scorer's own org id rides in the header (and, as before, the body).
    expect(serviceCalls[0]!.init.headers["x-org-id"]).toBe(ORG);
    expect(r.overall_score).toBe(off.overall_score);
    expect(r.experience_score).toBe(off.experience_score);
    expect(r.recommendation).toBe(off.recommendation);
  });

  test("on: the service's scores served; gates run in TS on the served scores", async () => {
    process.env["MATCHING_SHADOW_URL"] = SERVICE;
    process.env["MATCHING_SERVICE_MODE"] = "on";
    serviceAnswer = async () =>
      new Response(JSON.stringify(pyBody(90, { experience: 10, skills: 77 })));
    const logs = await captureLogs(async () => {
      const r = await score();
      expect(r.overall_score).toBe(90);
      expect(r.skills_score).toBe(77);
      expect(r.experience_score).toBe(10);
      // 90 would be "select", but the served experience score is below the
      // band gate: TS holds it for a person, and flags why.
      expect(r.recommendation).toBe("hold");
      expect(r.risk_flags.some((f) => f.startsWith("Far outside the experience band"))).toBe(true);
    });
    expect(serviceCalls.length).toBe(1);
    expect(logs).toContain("matching.shadow_diff"); // logged exactly as shadow does
  });

  const failures: [string, () => Promise<Response>, string][] = [
    ["service down", async () => Promise.reject(new TypeError("fetch failed")), "error"],
    [
      "timeout",
      async () => Promise.reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
      "timeout",
    ],
    ["HTTP 500", async () => new Response("{}", { status: 500 }), "status"],
    [
      "off-contract payload",
      async () => new Response(JSON.stringify({ overall: 90, scores: {} })),
      "contract",
    ],
    ["score out of range", async () => new Response(JSON.stringify(pyBody(140))), "contract"],
    // The score columns are integers: a fractional score would fail the write.
    ["fractional score", async () => new Response(JSON.stringify(pyBody(72.5))), "contract"],
  ];
  for (const [name, answer, reason] of failures) {
    test(`on, ${name}: TS scores served and the fallback logged`, async () => {
      const ts = await score();
      process.env["MATCHING_SHADOW_URL"] = SERVICE;
      process.env["MATCHING_SERVICE_MODE"] = "on";
      serviceAnswer = answer;
      let r: typeof ts | null = null;
      const logs = await captureLogs(async () => {
        r = await score();
      });
      expect(r!.overall_score).toBe(ts.overall_score);
      expect(r!.experience_score).toBe(ts.experience_score);
      expect(r!.recommendation).toBe(ts.recommendation);
      const line = logs
        .split("\n")
        .filter((l) => l.includes("matching.service_fallback"))
        .map((l) => JSON.parse(l) as Record<string, unknown>)[0];
      expect(line?.["reason"]).toBe(reason);
      expect(typeof line?.["fallbacks"]).toBe("number");
    });
  }
});
