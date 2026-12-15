/**
 * The analytics-ml service caller (apps/web/src/server/analytics/shadow.ts)
 * for selection parity, pool coverage and demand outlook:
 *  - the TS computations give the golden responses for the golden requests
 *    shared with services/analytics-ml (whose pytest checks the service gives
 *    the same numbers);
 *  - off = no call; shadow = TS result served, the service called in the
 *    background; on = the service's result served;
 *  - on with the service down, timing out or off-contract = TS served and
 *    the fallback logged;
 *  - the call goes through serviceFetch; logs carry numbers only;
 *  - every call carries x-org-id (the request's orgId) and x-request-id (9c B.6).
 */
import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// The structured logger loads the server env; throwaway values (CI sets real ones).
process.env["DATABASE_URL"] ??= "postgres://127.0.0.1:1/none";
process.env["SESSION_SECRET"] ??= crypto.randomUUID() + crypto.randomUUID();

const GOLDEN = join(import.meta.dir, "../services/analytics-ml/tests/golden");
const golden = (name: string) => JSON.parse(readFileSync(join(GOLDEN, `${name}.json`), "utf8"));
const parityReq = golden("analytics-selection-parity-request");
const parityRes = golden("analytics-selection-parity-response");
const coverageReq = golden("analytics-pool-coverage-request");
const coverageRes = golden("analytics-pool-coverage-response");
const outlookReq = golden("analytics-demand-outlook-request");
const outlookRes = golden("analytics-demand-outlook-response");

// selectionParity's one query returns the golden pairs (no database).
const realDb = await import("@ats/db/server");
mock.module("@ats/db/server", () => ({
  ...realDb,
  db: { select: () => ({ from: () => ({ where: async () => parityReq.pairs }) }) },
}));

const { selectionParity } = await import("../packages/matching/src/server/bias.server");
const { registerSelectionParityHook } =
  await import("../packages/matching/src/server/match-shadow-hook");
const { computeCoverage, summariseCoverage } = await import("../apps/web/src/lib/pool-coverage");
const { roleTrends, historyQuarters, rankOutlook, MIN_HISTORY_QUARTERS } =
  await import("../apps/web/src/lib/demand-outlook");
const { selectionParityService, poolCoverageService, demandOutlookService } =
  await import("../apps/web/src/server/analytics/shadow");

const ORG = parityReq.orgId as string;
const TOKEN = crypto.randomUUID();
const SERVICE = "http://analytics-ml.internal:8080";

type Call = { url: string; body: string; headers: Record<string, string> };
let calls: Call[] = [];
let answer: (url: string) => Promise<Response> = async () => new Response("{}");
const deps = {
  token: async () => TOKEN,
  fetch: async (url: string, init: { body: string; headers: Record<string, string> }) => {
    calls.push({ url, body: init.body, headers: init.headers });
    return answer(url);
  },
};
const goldenAnswer = async (url: string) =>
  new Response(
    JSON.stringify(
      url.endsWith("/selection-parity")
        ? parityRes
        : url.endsWith("/pool-coverage")
          ? coverageRes
          : outlookRes,
    ),
  );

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
  calls = [];
  rawFetchCalls = 0;
  answer = goldenAnswer;
  registerSelectionParityHook(null);
  delete process.env["ANALYTICS_SHADOW_URL"];
  delete process.env["ANALYTICS_SERVICE_MODE"];
});

async function captureLogs(fn: () => Promise<unknown>): Promise<string[]> {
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
  return raw
    .join("")
    .split("\n")
    .filter((l) => l.includes('"analytics.'));
}
const flush = () => new Promise((r) => setTimeout(r, 10));

// The TS side of each computation on the golden requests.
const coverageNow = new Date(coverageReq.now);
const coveragePool = coverageReq.pool.map((p: { seenAt: string }) => ({
  ...p,
  id: "x",
  seenAt: new Date(p.seenAt),
}));
const tsCoverage = () => computeCoverage(coverageReq.demands, coveragePool, coverageNow);
const outlookNow = new Date(outlookReq.now);
const outlookReqs = outlookReq.requisitions.map((r: { createdAt: string }) => ({
  ...r,
  createdAt: new Date(r.createdAt),
}));
const tsOutlook = () => {
  const history = historyQuarters(outlookReqs, outlookNow);
  return {
    historyQuarters: history,
    thinHistory: history < MIN_HISTORY_QUARTERS,
    rows: rankOutlook({
      trends: roleTrends(outlookReqs, outlookNow),
      market: outlookReq.market,
      emerging: outlookReq.emerging,
      coverage: outlookReq.coverage,
      historyQuarters: history,
      marketGrounded: outlookReq.marketGrounded,
      limit: outlookReq.limit,
    }),
  };
};
const outlookInput = () => ({
  orgId: ORG,
  now: outlookNow,
  requisitions: outlookReqs,
  market: outlookReq.market,
  emerging: outlookReq.emerging,
  coverage: outlookReq.coverage,
  marketGrounded: outlookReq.marketGrounded,
  limit: outlookReq.limit,
});

describe("golden fixtures: the TS computations give the shared numbers", () => {
  test("selection parity (bias.server, query stubbed with the golden pairs)", async () => {
    expect(await selectionParity(ORG)).toEqual(parityRes);
  });
  test("pool coverage", () => {
    const rows = tsCoverage();
    expect(rows).toEqual(coverageRes.rows);
    expect(summariseCoverage(rows)).toEqual(coverageRes.summary);
  });
  test("demand outlook", () => {
    const ts = tsOutlook();
    expect(ts.rows).toEqual(outlookRes.rows);
    expect(ts.historyQuarters).toBe(outlookRes.historyQuarters);
    expect(ts.thinHistory).toBe(outlookRes.thinHistory);
    expect(roleTrends(outlookReqs, outlookNow)).toEqual(outlookRes.trends);
  });
});

// A service result that differs from TS, so "served" is visible.
const altered = {
  parity: { rows: [], breaches: [] },
  coverage: { ...coverageRes, rows: coverageRes.rows.slice(0, 1) },
  outlook: { ...outlookRes, rows: outlookRes.rows.slice(0, 1) },
};
const alteredAnswer = async (url: string) =>
  new Response(
    JSON.stringify(
      url.endsWith("/selection-parity")
        ? altered.parity
        : url.endsWith("/pool-coverage")
          ? altered.coverage
          : altered.outlook,
    ),
  );

const runAll = async () => ({
  parity: await selectionParityService(ORG, parityReq.pairs, parityRes, deps),
  coverage: await poolCoverageService(
    ORG,
    coverageReq.demands,
    coveragePool,
    coverageNow,
    tsCoverage(),
    deps,
  ),
  outlook: await demandOutlookService(outlookInput(), tsOutlook(), deps),
});

describe("modes", () => {
  test("off: TS results, no call", async () => {
    answer = alteredAnswer;
    const r = await runAll();
    await flush();
    expect(calls.length).toBe(0);
    expect(r.parity).toBe(parityRes);
    expect(r.coverage).toEqual(coverageRes.rows);
    expect(r.outlook.rows).toEqual(outlookRes.rows);
  });

  test("shadow: TS results served, each computation called, the wire carries no ids", async () => {
    process.env["ANALYTICS_SHADOW_URL"] = SERVICE;
    answer = alteredAnswer;
    let r: Awaited<ReturnType<typeof runAll>> | null = null;
    const logs = await captureLogs(async () => {
      r = await runAll();
      await flush();
    });
    expect(r!.parity).toBe(parityRes);
    expect(r!.coverage).toEqual(coverageRes.rows);
    expect(r!.outlook.rows).toEqual(outlookRes.rows);
    expect(calls.map((c) => c.url.slice(SERVICE.length)).sort()).toEqual([
      "/demand-outlook",
      "/pool-coverage",
      "/selection-parity",
    ]);
    const coverageBody = JSON.parse(calls.find((c) => c.url.endsWith("/pool-coverage"))!.body);
    expect(Object.keys(coverageBody.pool[0]).sort()).toEqual(["isInternal", "seenAt", "skills"]);
    expect(logs.filter((l) => l.includes("analytics.shadow_diff")).length).toBe(3);
    for (const c of calls) {
      expect(c.headers["x-org-id"]).toBe(ORG);
      expect(c.headers["x-request-id"]).toMatch(/^[A-Za-z0-9._:-]{1,128}$/);
    }
  });

  test("shadow with matching numbers logs a match", async () => {
    process.env["ANALYTICS_SHADOW_URL"] = SERVICE;
    const logs = await captureLogs(async () => {
      await runAll();
      await flush();
    });
    expect(logs.filter((l) => l.includes("analytics.shadow_match")).length).toBe(3);
  });

  test("on: the service's results served", async () => {
    process.env["ANALYTICS_SHADOW_URL"] = SERVICE;
    process.env["ANALYTICS_SERVICE_MODE"] = "on";
    answer = alteredAnswer;
    const r = await runAll();
    expect(r.parity).toEqual({ rows: [], breaches: [] });
    expect(r.coverage).toEqual(altered.coverage.rows);
    expect(r.outlook.rows).toEqual(altered.outlook.rows);
  });

  test("on through bias.server's hook: selectionParity serves the service result", async () => {
    process.env["ANALYTICS_SHADOW_URL"] = SERVICE;
    process.env["ANALYTICS_SERVICE_MODE"] = "on";
    answer = alteredAnswer;
    registerSelectionParityHook((orgId, pairs, ts) =>
      selectionParityService(orgId, pairs, ts, deps),
    );
    expect(await selectionParity(ORG)).toEqual({ rows: [], breaches: [] });
    expect(JSON.parse(calls[0]!.body).pairs.length).toBe(parityReq.pairs.length);
  });

  const failures: [string, (url: string) => Promise<Response>, string][] = [
    ["service down", async () => Promise.reject(new TypeError("fetch failed")), "error"],
    [
      "timeout",
      async () => Promise.reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
      "timeout",
    ],
    ["HTTP 500", async () => new Response("{}", { status: 500 }), "status"],
    ["off-contract payload", async () => new Response(JSON.stringify({ rows: "x" })), "contract"],
  ];
  for (const [name, failing, reason] of failures) {
    test(`on, ${name}: TS results served and each fallback logged`, async () => {
      process.env["ANALYTICS_SHADOW_URL"] = SERVICE;
      process.env["ANALYTICS_SERVICE_MODE"] = "on";
      answer = failing;
      let r: Awaited<ReturnType<typeof runAll>> | null = null;
      const logs = await captureLogs(async () => {
        r = await runAll();
      });
      expect(r!.parity).toBe(parityRes);
      expect(r!.coverage).toEqual(coverageRes.rows);
      expect(r!.outlook.rows).toEqual(outlookRes.rows);
      const lines = logs
        .filter((l) => l.includes("analytics.service_fallback"))
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      expect(lines.map((l) => l["reason"])).toEqual([reason, reason, reason]);
      for (const l of lines) expect(typeof l["fallbacks"]).toBe("number");
    });
  }

  test("on without a stored token: TS served, fallback logged, no call", async () => {
    process.env["ANALYTICS_SHADOW_URL"] = SERVICE;
    process.env["ANALYTICS_SERVICE_MODE"] = "on";
    const r = await selectionParityService(ORG, parityReq.pairs, parityRes, {
      ...deps,
      token: async () => null,
    });
    expect(r).toBe(parityRes);
    expect(calls.length).toBe(0);
  });

  test("on with an org id the services would refuse: TS served, no_org logged, no call", async () => {
    process.env["ANALYTICS_SHADOW_URL"] = SERVICE;
    process.env["ANALYTICS_SERVICE_MODE"] = "on";
    let r: unknown = null;
    const logs = await captureLogs(async () => {
      r = await selectionParityService("acme", parityReq.pairs, parityRes, deps);
    });
    expect(r).toBe(parityRes);
    expect(calls.length).toBe(0);
    expect(logs.some((l) => l.includes('"reason":"no_org"'))).toBe(true);
  });
});

describe("serviceFetch and log hygiene", () => {
  test("a loopback service URL is refused by serviceFetch's guard; raw fetch is never used", async () => {
    process.env["ANALYTICS_SHADOW_URL"] = "http://127.0.0.1:9";
    process.env["ANALYTICS_SERVICE_MODE"] = "on";
    let r: unknown = null;
    const logs = await captureLogs(async () => {
      r = await selectionParityService(ORG, parityReq.pairs, parityRes, {
        token: async () => TOKEN,
      });
    });
    expect(r).toBe(parityRes);
    expect(rawFetchCalls).toBe(0);
    expect(logs.some((l) => l.includes("analytics.service_fallback"))).toBe(true);
  });

  test("diff lines hold numbers and booleans only: no labels, skills or evidence", async () => {
    process.env["ANALYTICS_SHADOW_URL"] = SERVICE;
    answer = alteredAnswer;
    const logs = await captureLogs(async () => {
      await runAll();
      await flush();
    });
    expect(logs.length).toBeGreaterThan(0);
    const joined = logs.join("\n");
    for (const s of ["referral", "Backend", "Postgres", "Synthetic fixture", "R-1"])
      expect(joined).not.toContain(s);
    for (const line of logs) {
      const {
        severity: _s,
        time: _t,
        msg: _m,
        computation,
        ...rest
      } = JSON.parse(line) as Record<string, unknown>;
      expect(["selection_parity", "pool_coverage", "demand_outlook"]).toContain(computation);
      for (const v of Object.values(rest)) expect(["number", "boolean"]).toContain(typeof v);
    }
  });
});
