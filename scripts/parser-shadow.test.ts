/**
 * The parser service caller (apps/web/src/server/parser/shadow.ts), Phase 9b
 * shadow and Phase 9c "on":
 *  - off (no PARSER_SHADOW_URL) = no call; shadow (URL, no mode) = TS text
 *    served; on = the service's text served;
 *  - on with the service down, timing out or answering off-contract = TS text
 *    served and a fallback line logged;
 *  - the call goes through serviceFetch (safeFetch's guards), never raw fetch;
 *  - logs carry field names, lengths and reason codes only — never text,
 *    filenames or hashes of them;
 *  - every call carries x-org-id and x-request-id (9c B.6): the org id the
 *    caller of attachmentText passed wins over the org in scope, so a parse
 *    run outside any tenant scope (an inbound CV mail under system scope)
 *    is still compared when its caller knows the org.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";

// The structured logger loads the server env; give it throwaway values
// (CI sets real ones). No database is touched.
process.env["DATABASE_URL"] ??= "postgres://127.0.0.1:1/none";
process.env["SESSION_SECRET"] ??= crypto.randomUUID() + crypto.randomUUID();

const { shadowParseCompare, parseServe, buildShadowDiff, parseOrgId } =
  await import("../apps/web/src/server/parser/shadow");
const { attachmentText, registerParseServeHook, registerParseShadowHook } =
  await import("../packages/std/src/server/cv-text.server");
const { serviceConfig } = await import("../apps/web/src/server/service-mode");
const { withOrg, withSystem } = await import("../apps/web/src/server/org-scope");
// The app's real registrations (std-ports), built with the test's token and fetch.
const { parseHooks } = await import("../apps/web/src/std-ports.server");
// The careers-inbox CV branch (@ats/candidates), reached by the mail transport under system scope.
const { handleCvInbound } = await import("../packages/candidates/src/server/inbound-cv.handler");
const { agentRunScope } = await import("@ats/ai/server");
const { withRequestContext, contextFromHeaders } = await import("@ats/observability/server");

// Generated per run — no credential-shaped literal in the repo.
const TOKEN = crypto.randomUUID();
const SERVICE = "http://parser-py.internal:8080";
const ORG = crypto.randomUUID();

type Call = { url: string; init: { method: string; headers: Record<string, string> } };
let serviceCalls: Call[] = [];
let serviceAnswer: () => Promise<Response> = async () =>
  new Response(JSON.stringify({ text: "hello" }), { status: 200 });
const serviceFetch = async (url: string, init: Call["init"]) => {
  serviceCalls.push({ url, init });
  return serviceAnswer();
};
const deps = { token: async () => TOKEN, orgId: async () => ORG, fetch: serviceFetch };

// Raw fetch is only the TS parser worker's (parseRemote); the service never uses it.
let rawFetchCalls: string[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request) => {
  rawFetchCalls.push(String(input));
  return new Response(JSON.stringify({ text: "ts text" }), { status: 200 });
}) as typeof fetch;

afterAll(() => {
  globalThis.fetch = realFetch;
});

afterEach(() => {
  serviceCalls = [];
  rawFetchCalls = [];
  serviceAnswer = async () => new Response(JSON.stringify({ text: "hello" }), { status: 200 });
  for (const v of ["PARSER_SHADOW_URL", "PARSER_SERVICE_MODE", "PARSER_URL"]) delete process.env[v];
});

async function captureLogs(fn: () => Promise<unknown>): Promise<string> {
  const lines: string[] = [];
  const [out, err] = [process.stdout.write, process.stderr.write];
  const capture = ((chunk: string | Uint8Array) => {
    lines.push(String(chunk));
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
  return lines.join("");
}

describe("service mode (deployment config)", () => {
  test("no URL = off; URL without mode = shadow; on; explicit off; unknown = shadow", () => {
    expect(serviceConfig("parser")).toEqual({ mode: "off", url: null });
    process.env["PARSER_SERVICE_MODE"] = "on";
    expect(serviceConfig("parser").mode).toBe("off"); // a mode without a URL stays off
    process.env["PARSER_SHADOW_URL"] = SERVICE;
    delete process.env["PARSER_SERVICE_MODE"];
    expect(serviceConfig("parser")).toEqual({ mode: "shadow", url: SERVICE });
    process.env["PARSER_SERVICE_MODE"] = " ON ";
    expect(serviceConfig("parser").mode).toBe("on");
    process.env["PARSER_SERVICE_MODE"] = "off";
    expect(serviceConfig("parser")).toEqual({ mode: "off", url: null });
    process.env["PARSER_SERVICE_MODE"] = "typo";
    expect(serviceConfig("parser").mode).toBe("shadow");
  });
});

describe("parser shadow hook", () => {
  test("calls the service with the worker's exact wire", async () => {
    process.env["PARSER_SHADOW_URL"] = SERVICE;
    await shadowParseCompare("cv.pdf", new TextEncoder().encode("hello"), "hello", deps);
    expect(serviceCalls.length).toBe(1);
    expect(serviceCalls[0]!.url).toBe(`${SERVICE}/parse`);
    expect(serviceCalls[0]!.init.method).toBe("POST");
    const headers = serviceCalls[0]!.init.headers;
    expect(headers["authorization"]).toBe(`Bearer ${TOKEN}`);
    expect(headers["x-parser-token"]).toBeUndefined();
    expect(headers["x-file-name"]).toBe(encodeURIComponent("cv.pdf"));
    expect(headers["content-type"]).toBe("application/octet-stream");
    expect(headers["x-org-id"]).toBe(ORG);
    expect(headers["x-request-id"]).toMatch(/^[A-Za-z0-9._:-]{1,128}$/);
  });

  test("identity: the org in tenant scope, else the agent run's; the request's trace id", async () => {
    process.env["PARSER_SHADOW_URL"] = SERVICE;
    const scoped = { token: deps.token, fetch: deps.fetch }; // no orgId: the default lookup
    const bytes = new TextEncoder().encode("hello");
    await withOrg(ORG, () => shadowParseCompare("cv.pdf", bytes, "hello", scoped));
    const runOrg = crypto.randomUUID();
    await agentRunScope.run({ runId: crypto.randomUUID(), orgId: runOrg, agentType: "t" }, () =>
      shadowParseCompare("cv.pdf", bytes, "hello", scoped),
    );
    const ctx = contextFromHeaders(new Headers());
    await withRequestContext(ctx, () => shadowParseCompare("cv.pdf", bytes, "hello", deps));
    await shadowParseCompare("cv.pdf", bytes, "hello", deps);
    const sent = serviceCalls.map((c) => c.init.headers);
    expect(sent.map((h) => h["x-org-id"])).toEqual([ORG, runOrg, ORG, ORG]);
    expect(sent[2]!["x-request-id"]).toBe(ctx.traceId);
    // Outside a request: a fresh id per call.
    expect(sent[3]!["x-request-id"]).not.toBe(sent[0]!["x-request-id"]);
  });

  test("no org in scope: shadow makes no call, on serves the TS text (no_org)", async () => {
    process.env["PARSER_SHADOW_URL"] = SERVICE;
    const noOrg = { ...deps, orgId: async () => undefined };
    const bytes = new TextEncoder().encode("hello");
    const shadowLogs = await captureLogs(() => shadowParseCompare("cv.pdf", bytes, "hello", noOrg));
    expect(shadowLogs).toContain("parser.shadow_skipped");
    process.env["PARSER_SERVICE_MODE"] = "on";
    let served = "";
    const logs = await captureLogs(async () => {
      served = await parseServe("cv.pdf", bytes, "ts text", {
        ...noOrg,
        orgId: async () => "acme",
      });
    });
    expect(served).toBe("ts text");
    expect(logs).toContain('"reason":"no_org"');
    expect(serviceCalls.length).toBe(0);
  });

  test("no-op without PARSER_SHADOW_URL (off by default)", async () => {
    await shadowParseCompare("cv.pdf", new TextEncoder().encode("hello"), "hello", deps);
    expect(serviceCalls.length).toBe(0);
  });

  test("stays off when no parser service token is stored", async () => {
    process.env["PARSER_SHADOW_URL"] = SERVICE;
    await shadowParseCompare("cv.pdf", new TextEncoder().encode("hello"), "hello", {
      ...deps,
      token: async () => null,
    });
    expect(serviceCalls.length).toBe(0);
  });

  test("a shadow failure never throws into the caller", async () => {
    process.env["PARSER_SHADOW_URL"] = SERVICE;
    serviceAnswer = async () => {
      throw new Error("connection refused");
    };
    await expect(
      shadowParseCompare("cv.pdf", new Uint8Array([1]), "", deps),
    ).resolves.toBeUndefined();
  });
});

describe("the call goes through serviceFetch, never raw fetch", () => {
  test("shadow: a loopback service URL is refused by serviceFetch's guard", async () => {
    process.env["PARSER_SHADOW_URL"] = "http://127.0.0.1:9";
    const logs = await captureLogs(() =>
      shadowParseCompare("cv.pdf", new Uint8Array([1]), "x", {
        token: async () => TOKEN,
        orgId: async () => ORG,
      }),
    );
    expect(rawFetchCalls.length).toBe(0);
    expect(logs).toContain("parser.shadow_unavailable");
  });

  test("on: the same refusal falls back to the TS text", async () => {
    process.env["PARSER_SHADOW_URL"] = "http://127.0.0.1:9";
    process.env["PARSER_SERVICE_MODE"] = "on";
    let served = "";
    const logs = await captureLogs(async () => {
      served = await parseServe("cv.pdf", new Uint8Array([1]), "ts text", {
        token: async () => TOKEN,
        orgId: async () => ORG,
      });
    });
    expect(served).toBe("ts text");
    expect(rawFetchCalls.length).toBe(0);
    expect(logs).toContain("parser.service_fallback");
  });
});

// The app's registrations (std-ports.server.ts parseHooks), with the test's token and fetch.
const hooks = parseHooks({ token: deps.token, fetch: deps.fetch });
registerParseShadowHook(hooks.shadow);
registerParseServeHook(hooks.serve);
const flush = () => new Promise((r) => setTimeout(r, 10));

describe("served text per mode (std attachmentText with the app's hooks)", () => {
  const bytes = new TextEncoder().encode("%PDF-1.4");
  const forOrg = { orgId: ORG };

  test("off: TS text served, no service call", async () => {
    process.env["PARSER_URL"] = "http://parser-worker.test";
    expect(await attachmentText("cv.pdf", bytes)).toBe("ts text");
    await flush();
    expect(serviceCalls.length).toBe(0);
  });

  test("shadow: TS text served, the service still called", async () => {
    process.env["PARSER_URL"] = "http://parser-worker.test";
    process.env["PARSER_SHADOW_URL"] = SERVICE;
    expect(await attachmentText("cv.pdf", bytes, forOrg)).toBe("ts text");
    await flush();
    expect(serviceCalls.length).toBe(1);
  });

  test("on: the service's text served; the TS parse still ran", async () => {
    process.env["PARSER_URL"] = "http://parser-worker.test";
    process.env["PARSER_SHADOW_URL"] = SERVICE;
    process.env["PARSER_SERVICE_MODE"] = "on";
    const logs = await captureLogs(async () => {
      expect(await attachmentText("cv.pdf", bytes, forOrg)).toBe("hello");
    });
    expect(rawFetchCalls).toEqual(["http://parser-worker.test/parse"]);
    expect(serviceCalls.length).toBe(1);
    expect(logs).toContain("parser.shadow_diff"); // logged exactly as shadow does
  });

  const failures: [string, () => Promise<Response>, string][] = [
    ["service down", async () => Promise.reject(new TypeError("fetch failed")), "error"],
    [
      "timeout",
      async () => Promise.reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
      "timeout",
    ],
    ["HTTP 503", async () => new Response("{}", { status: 503 }), "status"],
    ["off-contract payload", async () => new Response(JSON.stringify({ text: 5 })), "contract"],
    ["non-JSON body", async () => new Response("<html>"), "contract"],
  ];
  for (const [name, answer, reason] of failures) {
    test(`on, ${name}: TS text served and the fallback logged`, async () => {
      process.env["PARSER_URL"] = "http://parser-worker.test";
      process.env["PARSER_SHADOW_URL"] = SERVICE;
      process.env["PARSER_SERVICE_MODE"] = "on";
      serviceAnswer = answer;
      let served = "";
      const logs = await captureLogs(async () => {
        served = await attachmentText("anita-cv.pdf", bytes, forOrg);
      });
      expect(served).toBe("ts text");
      const line = logs
        .split("\n")
        .filter((l) => l.includes("parser.service_fallback"))
        .map((l) => JSON.parse(l) as Record<string, unknown>)[0];
      expect(line?.["reason"]).toBe(reason);
      expect(typeof line?.["fallbacks"]).toBe("number");
      expect(logs).not.toContain("anita");
    });
  }

  test("on without a stored token: TS text served, fallback logged, no call", async () => {
    process.env["PARSER_SHADOW_URL"] = SERVICE;
    process.env["PARSER_SERVICE_MODE"] = "on";
    let served = "";
    const logs = await captureLogs(async () => {
      served = await parseServe("cv.pdf", bytes, "ts text", { ...deps, token: async () => null });
    });
    expect(served).toBe("ts text");
    expect(serviceCalls.length).toBe(0);
    expect(logs).toContain('"reason":"no_token"');
  });
});

describe("the caller's org id (attachmentText's orgId option)", () => {
  const bytes = new TextEncoder().encode("%PDF-1.4");
  const EXPLICIT = crypto.randomUUID();
  const SCOPED = crypto.randomUUID();
  const sentOrgs = () => serviceCalls.map((c) => c.init.headers["x-org-id"]);

  test("parseOrgId: the explicit org wins over the tenant scope and the agent run", async () => {
    expect(await withOrg(SCOPED, () => parseOrgId(EXPLICIT)())).toBe(EXPLICIT);
    const run = { runId: crypto.randomUUID(), orgId: SCOPED, agentType: "t" };
    expect(await agentRunScope.run(run, () => parseOrgId(EXPLICIT)())).toBe(EXPLICIT);
    // None given: the org in scope, as before.
    expect(await withOrg(SCOPED, () => parseOrgId(undefined)())).toBe(SCOPED);
    expect(await withOrg(SCOPED, () => parseOrgId(null)())).toBe(SCOPED);
    expect(await parseOrgId()()).toBeUndefined();
  });

  test("shadow: the explicit org is sent, and wins over the org in scope", async () => {
    process.env["PARSER_URL"] = "http://parser-worker.test";
    process.env["PARSER_SHADOW_URL"] = SERVICE;
    await withSystem(() => attachmentText("cv.pdf", bytes, { orgId: EXPLICIT }));
    await withOrg(SCOPED, () => attachmentText("cv.pdf", bytes, { orgId: EXPLICIT }));
    await withOrg(SCOPED, () => attachmentText("cv.pdf", bytes));
    await flush();
    expect(sentOrgs()).toEqual([EXPLICIT, EXPLICIT, SCOPED]);
  });

  test("on: the service call carries the explicit org over the org in scope", async () => {
    process.env["PARSER_URL"] = "http://parser-worker.test";
    process.env["PARSER_SHADOW_URL"] = SERVICE;
    process.env["PARSER_SERVICE_MODE"] = "on";
    const served = await withOrg(SCOPED, () =>
      attachmentText("cv.pdf", bytes, { orgId: EXPLICIT }),
    );
    expect(served).toBe("hello");
    expect(sentOrgs()).toEqual([EXPLICIT]);
  });

  test("no org given and none in scope: still skipped with parser.shadow_skipped", async () => {
    process.env["PARSER_URL"] = "http://parser-worker.test";
    process.env["PARSER_SHADOW_URL"] = SERVICE;
    const logs = await captureLogs(async () => {
      await withSystem(() => attachmentText("cv.pdf", bytes));
      await flush();
    });
    expect(serviceCalls.length).toBe(0);
    expect(logs).toContain("parser.shadow_skipped");
  });

  test("the org id goes only into the header: not in the URL or any log line", async () => {
    process.env["PARSER_URL"] = "http://parser-worker.test";
    process.env["PARSER_SHADOW_URL"] = SERVICE;
    const logs = await captureLogs(async () => {
      await attachmentText("cv.pdf", bytes, { orgId: EXPLICIT });
      await flush();
    });
    expect(serviceCalls.length).toBe(1);
    expect(serviceCalls[0]!.url).toBe(`${SERVICE}/parse`);
    expect(logs).toContain("parser.shadow_diff");
    expect(logs).not.toContain(EXPLICIT);
    expect(rawFetchCalls.join(" ")).not.toContain(EXPLICIT);
  });

  test("an inbound CV mail under system scope is compared for the mailbox's org", async () => {
    process.env["PARSER_URL"] = "http://parser-worker.test";
    process.env["PARSER_SHADOW_URL"] = SERVICE;
    const mailOrg = crypto.randomUUID();
    const cv = {
      filename: "cv.pdf",
      contentType: "application/pdf",
      content: Buffer.from("%PDF-1.4").toString("base64"),
    };
    // The parser answers too little text, so the handler stops before any
    // database work ("could not be read") — the parse and its shadow still ran.
    let result: { status: string } | undefined;
    const logs = await captureLogs(async () => {
      result = await withSystem(() =>
        handleCvInbound(
          {
            orgId: mailOrg,
            mail: { to: "careers@example.com", from: "applicant@example.com" },
            sender: { email: "applicant@example.com", name: null },
            addresses: ["careers@example.com"],
            attachments: [cv],
          },
          crypto.randomUUID(),
          cv,
        ),
      );
      await flush();
    });
    expect(result?.status).toBe("error");
    expect(sentOrgs()).toEqual([mailOrg]);
    expect(logs).not.toContain("parser.shadow_skipped");
  });
});

describe("comparison logs carry no document content", () => {
  const cvText = "Anita Das, platform engineer, Kubernetes and Go.";
  const cvFile = "anita-das-cv.pdf";

  test("the diff object holds only known field names with number/boolean values", () => {
    const diff = buildShadowDiff(cvFile, new TextEncoder().encode(cvText), cvText, "hello", 3);
    expect(Object.keys(diff).sort()).toEqual(
      ["bytes", "equal", "filenameLen", "firstDiffAt", "ms", "pyChars", "tsChars"].sort(),
    );
    for (const v of Object.values(diff)) expect(["number", "boolean"]).toContain(typeof v);
  });

  test("structured log lines (observability logger) never carry CV text or the filename", async () => {
    process.env["PARSER_SHADOW_URL"] = SERVICE;
    const joined = await captureLogs(() =>
      shadowParseCompare(
        cvFile,
        new TextEncoder().encode(cvText),
        `${cvText}\n[Hidden text removed from this document: 57 characters]`,
        deps,
      ),
    );
    expect(joined).toContain("parser.shadow_diff");
    expect(joined).toContain("firstDiffAt");
    expect(joined).not.toContain("Anita");
    expect(joined).not.toContain(cvFile);
    expect(joined).not.toContain("Hidden text removed");
    expect(joined).not.toMatch(/"\w*sha\w*":/i);
  });

  test("the on path logs the same way: no text, no filename", async () => {
    process.env["PARSER_SHADOW_URL"] = SERVICE;
    process.env["PARSER_SERVICE_MODE"] = "on";
    serviceAnswer = async () => new Response(JSON.stringify({ text: "Anita Das (service)" }));
    const joined = await captureLogs(() =>
      parseServe(cvFile, new TextEncoder().encode(cvText), cvText, deps),
    );
    expect(joined).toContain("parser.shadow_diff");
    expect(joined).not.toContain("Anita");
    expect(joined).not.toContain(cvFile);
  });
});
