/**
 * The gateway with `ai-core` switched on (src/server/ai-core-client.ts).
 *
 * 1. Same results: each case recorded from the TypeScript path is run again
 *    through ai-core. The service's side is what the real Python service
 *    answered (services/ai-core/tests/test_gateway_parity.py keeps that file
 *    true). The gateway must send the request that was checked there, write the
 *    same ledger rows and return the same result.
 * 2. Never paid for twice: the TypeScript path takes over only when nothing
 *    was sent.
 *
 * Everything is made up. No database, no network, no real keys.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  setSystemTime,
  test,
} from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";

import type { AgentMessage, AiConfig } from "@ats/ai/server";

type Row = Record<string, unknown>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- recorded JSON, read field by field
type Json = any;
type Call = "json" | "agent-step" | "embed" | "transcribe" | "models";
type Recording = { name: string; call: Call; request: Json; ledger: Row[]; result: Json };
type Reply = { ok: boolean; attempts: Row[]; vectors?: number[][] } & Row;

const golden = (file: string) =>
  JSON.parse(
    readFileSync(
      new URL(`../../../services/ai-core/tests/golden/${file}`, import.meta.url),
      "utf8",
    ),
  );
const RECORDINGS: Recording[] = golden("gateway-recordings.json");
const REPLIES: Record<string, Reply> = golden("service-replies.json");

const ORG = "00000000-0000-4000-8000-000000000001";
const URL_ = "http://ai-core.internal:8080";

let rows: Record<string, Row[]> = {};
let ledger: Row[] = [];
let logged: string[] = [];
process.env["DATABASE_URL"] ??= "postgres://nowhere.invalid/none";
process.env["SESSION_SECRET"] ??= "test-only-session-secret-0123456789abcdef";
for (const name of Object.keys(process.env))
  if (/^VERTEX_|^AI_STUB|^AI_CORE/.test(name)) delete process.env[name];

const realFetch = globalThis.fetch;
const schema = await import("../../db/src/server/schema");
const names = new Map<unknown, string>([
  [schema.aiSettings, "settings"],
  [schema.aiProviderCredentials, "credentials"],
]);
mock.module("@ats/db/server", () => ({
  ...schema,
  db: {
    select: () => ({
      from: (t: unknown) => {
        const found = rows[names.get(t) ?? ""] ?? [];
        const query = { where: () => query, limit: async () => found };
        return query;
      },
    }),
  },
}));
const keep =
  (level: string) =>
  (...line: unknown[]) =>
    void logged.push(JSON.stringify([level, ...line]));
mock.module("@ats/observability/server", () => ({
  voiceDebug: () => {},
  log: { info: keep("info"), warn: keep("warn"), error: keep("error") },
}));
mock.module("../src/server/ai-usage", () => ({
  recordAiUsage: async (row: Row) => {
    ledger.push(row);
  },
}));
mock.module("../src/server/ai-spend-cap", () => ({ spendCapRefusal: async () => null }));
mock.module("../src/server/training/capture.server", () => ({
  withInferenceCapture: (run: () => unknown) => run(),
  describeAttachment: () => ({}),
}));

const gateway = await import("../src/server/ai-gateway.server");
const { registerAiCorePort } = await import("../src/server/ai-core-client");

/* ------------------------------------------------------ the fake surroundings */

type Sent = { url: string; headers: Record<string, string>; body: Json; timeoutMs: number };
let service: Sent[] = [];
/** Requests the gateway made itself, past ai-core. */
let direct: string[] = [];

const signIn = async () => ({
  authorization: "Bearer test-service-token",
  "x-org-id": ORG,
  "x-request-id": "r1",
});

function serve(
  answer: (sent: Sent) => Response | Promise<Response>,
  connect: Parameters<typeof registerAiCorePort>[0] = signIn,
) {
  registerAiCorePort(connect, async (url, init) => {
    const sent = {
      url,
      headers: init.headers,
      body: JSON.parse(init.body),
      timeoutMs: init.timeoutMs,
    };
    service.push(sent);
    return answer(sent);
  });
}

const privateKey = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs8", format: "pem" })
  .toString();
const account = { client_email: "test@example.invalid", private_key: privateKey };

beforeAll(() => {
  setSystemTime(new Date("2026-12-25T09:00:00Z")); // the recordings' day: prompts carry the date
  globalThis.fetch = (async (input: string) => {
    const url = String(input);
    if (url.startsWith("https://oauth2.googleapis.com/"))
      return Response.json({ access_token: "test-access-token" });
    direct.push(url);
    return new Response(
      'data: {"choices":[{"delta":{"content":"{\\"from\\":\\"typescript\\"}"}}]}\n\n',
    );
  }) as unknown as typeof fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
  setSystemTime();
  delete process.env["AI_CORE_URL"];
  delete process.env["AI_CORE_FEATURES"];
});
beforeEach(() => {
  process.env["AI_CORE_URL"] = URL_;
  process.env["AI_CORE_FEATURES"] = "all";
  [rows, ledger, logged, service, direct] = [{}, [], [], [], []];
});

/* ------------------------------------------------------------ same results */

/** The gateway's config behind a recorded request. */
function configOf(request: Json, location: string): AiConfig {
  const { provider, model, apiKey, vertex } = request.config;
  if (!vertex) return { provider, model, apiKey };
  return {
    provider,
    model,
    apiKey: null,
    vertex: { project: vertex.project, location, serviceAccount: account as never },
  };
}

function save(config: AiConfig) {
  const v = config.vertex;
  rows = {
    settings: [{ provider: config.provider, model: config.model }],
    credentials: [
      {
        apiKey: v
          ? JSON.stringify({
              project: v.project,
              location: v.location,
              serviceAccount: v.serviceAccount,
            })
          : config.apiKey,
      },
    ],
  };
}

/** withToday() puts the date in front of a prompt; the recording holds the result. */
const undated = (system: string) => {
  const [before, after] = gateway.withToday("\u0001").split("\u0001") as [string, string];
  expect(system.startsWith(before) && system.endsWith(after)).toBe(true);
  return system.slice(before.length, system.length - after.length);
};

function run({ call, request: r }: Recording): Promise<unknown> {
  const config = r.config && configOf(r, "asia-south1");
  if (call === "models") return gateway.listProviderModels(r.provider, r.apiKey, ORG);
  if (call === "json") {
    const base = { system: undated(r.system), prompt: r.prompt, config, orgId: ORG };
    const feature = "candidate_score";
    return r.research
      ? gateway.aiResearchJson({ ...base, feature })
      : gateway.aiJson({ ...base, images: r.images, docs: r.docs, feature });
  }
  if (call === "agent-step") {
    const messages = r.messages.map((m: Json): AgentMessage => {
      if (m.role === "user") return { role: "user", content: m.content };
      if (m.role === "tool")
        return {
          role: "tool",
          toolCallId: m.toolCallId,
          name: m.name,
          content: m.content,
          ...(m.isError ? { isError: true } : {}),
        };
      const toolCalls = m.toolCalls?.map(({ signature, ...c }: Json) =>
        signature ? { ...c, signature } : c,
      );
      return { role: "assistant", content: m.content, ...(toolCalls ? { toolCalls } : {}) };
    });
    return gateway.aiAgentStep({
      system: undated(r.system),
      messages,
      tools: r.tools,
      config,
      orgId: ORG,
      feature: "agent_requisition",
      ...(r.maxOutputTokens ? { maxOutputTokens: r.maxOutputTokens } : {}),
      ...(r.thinking ? { thinking: r.thinking } : {}),
    });
  }
  // These two read the organisation's saved settings.
  save(config);
  if (call === "embed")
    return gateway.aiEmbed({ orgId: ORG, feature: "term_embed", texts: r.texts });
  return gateway.aiTranscribe({
    orgId: ORG,
    feature: "audio_transcribe",
    bytes: new Uint8Array(Buffer.from(r.audioBase64, "base64")),
    filename: r.filename,
    contentType: r.contentType,
  });
}

const plain = (v: unknown) => JSON.parse(JSON.stringify(v ?? null));

describe("same as the TypeScript path", () => {
  for (const c of RECORDINGS) {
    test(c.name, async () => {
      const reply = REPLIES[c.name]!;
      const batches = Math.ceil((c.request.texts?.length ?? 0) / 100);
      let batch = 0;
      serve(({ url }) => {
        // aiEmbed asks which embedding model the key has before it embeds.
        if (url.endsWith("/v1/models") && c.call !== "models")
          return Response.json({ ok: true, models: [], embeddingModel: c.request.config.model });
        if (c.call !== "embed" || batches < 2) return Response.json(reply);
        // The gateway sends 100 texts at a time; the recording holds both batches.
        const i = batch++;
        const attempt = reply.attempts[i]!;
        const ok = attempt["status"] === "ok";
        return Response.json({
          ok,
          status: ok ? 200 : reply["status"],
          message: attempt["message"],
          attempts: [attempt],
          vectors: ok ? Array.from({ length: i ? 3 : 100 }, (_, n) => [n, 0.1 * n, -1e-7]) : [],
        });
      });

      const result = plain(await run(c));

      const calls = service.filter((s) => c.call === "models" || !s.url.endsWith("/v1/models"));
      expect(direct).toEqual([]);
      for (const s of calls) {
        expect(s.url).toBe(`${URL_}/v1/${c.call}`);
        // It must outlast the service, and the internal fetch stops at 300 s.
        expect(s.timeoutMs).toBeGreaterThan(s.body.timeoutMs ?? 15_000);
        expect(s.timeoutMs).toBeLessThan(300_000);
      }
      if (c.call === "embed") {
        expect(calls.length).toBe(batches);
        expect(calls.flatMap((s) => s.body.texts)).toEqual(c.request.texts);
        for (const s of calls) expect(s.body.config).toEqual(c.request.config);
      } else {
        expect(calls.map((s) => s.body)).toEqual([c.request]);
      }

      const want = c.result;
      const wantLedger = structuredClone(c.ledger);
      if (c.name === "transcribe/openai/heard" || c.name === "transcribe/openai/silent") {
        // No tokens in these replies; the known difference in reading them has its own test below.
        expect(reply.attempts[0]!["usage"]).toBeNull();
      }
      // The TypeScript path leaves the status out when a provider gave none.
      if (c.call === "embed" && !want.ok) want.status ??= 502;
      expect(result).toEqual(want);
      expect(
        ledger.map((r) => ({
          status: r["status"],
          attempt: r["attempt"] ?? 1,
          promptTokens: r["promptTokens"],
          completionTokens: r["completionTokens"],
          totalTokens: r["totalTokens"],
          grounded: r["grounded"] ?? null,
          message: r["errorMessage"] ?? null,
        })) as Row[],
      ).toEqual(wantLedger);
      for (const r of ledger) {
        expect(r["orgId"]).toBe(ORG);
        expect(r["model"]).toBe(c.request.config.model);
        expect(r["durationMs"]).toBe(5);
      }
    });
  }
});

/* ------------------------------------------------ switching, and paying once */

const openai: AiConfig = { provider: "openai", model: "test-gpt", apiKey: "test-secret-key" };
const ask = (over: Row = {}) =>
  gateway.aiJson({
    system: "Score.",
    prompt: "private-candidate-text",
    config: openai,
    orgId: ORG,
    feature: "candidate_score",
    ...over,
  } as Parameters<typeof gateway.aiJson>[0]);
const usage = { promptTokens: 4, completionTokens: 2, totalTokens: 6 };
const good = (data: unknown = { from: "python" }) =>
  Response.json({
    ok: true,
    status: 200,
    message: null,
    data,
    grounded: null,
    attempts: [{ status: "ok", attempt: 1, durationMs: 5, usage, grounded: null, message: null }],
  });
const TYPESCRIPT = { ok: true, data: { from: "typescript" } };
const PYTHON = { ok: true, data: { from: "python" }, usage };

describe("switching", () => {
  const settings: [string, string | undefined, string | undefined, boolean][] = [
    ["nothing set", undefined, undefined, false],
    ["address only", URL_, undefined, false],
    ["features only", undefined, "all", false],
    ["empty list", URL_, " , ", false],
    ["another feature", URL_, "jd_parse,candidate_scores", false],
    ["this feature", URL_, "jd_parse, candidate_score", true],
    ["all", URL_, "all", true],
  ];
  for (const [what, url, features, on] of settings)
    test(`${what}: ${on ? "ai-core" : "TypeScript"}`, async () => {
      if (url === undefined) delete process.env["AI_CORE_URL"];
      if (features === undefined) delete process.env["AI_CORE_FEATURES"];
      else process.env["AI_CORE_FEATURES"] = features;
      serve(() => good());
      expect(await ask()).toMatchObject(on ? PYTHON : TYPESCRIPT);
      expect([service.length, direct.length]).toEqual(on ? [1, 0] : [0, 1]);
      expect(ledger).toHaveLength(1);
      expect(logged).toEqual([]);
    });
});

const failsWith = (cause: Row) => () => {
  throw Object.assign(new TypeError("fetch failed test-secret-key"), { cause });
};
const status = (code: number) => () => new Response('{"error":"x"}', { status: code });

describe("nothing was sent: the TypeScript path takes over, once", () => {
  const cases: [string, () => void, Row?][] = [
    ["connection refused", () => serve(failsWith({ code: "ECONNREFUSED" }))],
    [
      "name not found",
      () =>
        serve(() => {
          throw Object.assign(new Error("ENOTFOUND"), { syscall: "getaddrinfo" });
        }),
    ],
    [
      "no token",
      () =>
        serve(
          () => good(),
          async () => null,
        ),
    ],
    [
      "the token store is down",
      () =>
        serve(
          () => good(),
          async () => {
            throw new Error("test-secret-key");
          },
        ),
    ],
    ["no organisation", () => serve(() => good()), { orgId: null }],
    ...[400, 401, 404, 405, 413, 422].map((code): [string, () => void] => [
      `refused with ${code}`,
      () => serve(status(code)),
    ]),
  ];
  for (const [what, setUp, over] of cases)
    test(what, async () => {
      setUp();
      expect(await ask(over)).toMatchObject(TYPESCRIPT);
      expect(direct).toHaveLength(1);
      expect(ledger.map((r) => r["status"])).toEqual(["ok"]);
      expect(logged).toHaveLength(1);
      expect(logged[0]).toContain("ai_core.fallback");
      expect(logged[0]).not.toMatch(/secret|private/);
    });
});

describe("it may have been sent: a failure, never a second request", () => {
  const cases: [string, () => Response][] = [
    ["timeout", failsWith({ name: "AbortError" })],
    ["connection lost", failsWith({ code: "ECONNRESET" })],
    ["socket timed out", failsWith({ code: "ETIMEDOUT" })],
    ["closed by the other side", failsWith({ code: "UND_ERR_SOCKET" })],
    ["500", status(500)],
    ["502", status(502)],
    ["503", status(503)],
    ["not JSON", () => new Response("<html>")],
    ["another shape", () => Response.json({ ok: true, data: 1 })],
  ];
  for (const [what, answer] of cases)
    test(what, async () => {
      serve(answer);
      const r = await ask();
      expect(r).toMatchObject({ ok: false, status: 502 });
      // So the gateway's own failover to the organisation's second provider applies.
      expect(gateway.shouldFailOver(r)).toBe(true);
      expect(service).toHaveLength(1);
      expect(direct).toEqual([]);
      expect(ledger).toHaveLength(1);
      expect(ledger[0]).toMatchObject({ status: "error", totalTokens: 0 });
      expect(logged[0]).toContain("ai_core.failed");
      expect(JSON.stringify([r, ledger, logged])).not.toMatch(/secret|private/);
    });
});

test("a reply that fails its schema is asked again as attempt 2, both counted", async () => {
  let n = 0;
  serve(() => good(n++ ? { score: 7 } : { score: "high" }));
  const r = await ask({ schema: z.object({ score: z.number() }) });
  expect(r).toMatchObject({ ok: true, data: { score: 7 } });
  expect(service).toHaveLength(2);
  expect(direct).toEqual([]);
  expect(ledger.map((l) => [l["status"], l["attempt"]])).toEqual([
    ["ok", 1],
    ["ok", 2],
  ]);
});

test("tokens reported with a failure are counted", async () => {
  serve(() =>
    Response.json({
      ok: false,
      status: 502,
      message: "AI request failed: fetch failed",
      data: null,
      grounded: null,
      attempts: [
        { status: "error", attempt: 1, durationMs: 5, usage, grounded: null, message: "cut off" },
      ],
    }),
  );
  expect(await ask()).toMatchObject({ ok: false, status: 502 });
  expect(ledger[0]).toMatchObject({ status: "error", totalTokens: 6, errorMessage: "cut off" });
});

test("a cloud account's private key never leaves the gateway", async () => {
  serve(() => good());
  const vertex = { project: "test-project", location: "asia-south1", serviceAccount: account };
  await ask({ config: { ...openai, provider: "google", vertex } });
  expect(service[0]!.body.config).toEqual({
    provider: "google",
    model: "test-gpt",
    apiKey: null,
    vertex: { project: "test-project", location: "global", accessToken: "test-access-token" },
  });
  expect(JSON.stringify(service)).not.toContain("PRIVATE KEY");
});
