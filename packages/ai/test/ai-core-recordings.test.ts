/**
 * Recordings of the gateway's provider calls, for `services/ai-core`.
 *
 * Runs the real gateway with a fake network and records what it sends, what it
 * writes to the usage ledger and what it returns. The Python service must do
 * the same: `services/ai-core/tests/test_gateway_parity.py` replays this file.
 * When the gateway changes, this test fails until the recordings are renewed,
 * and then the Python test fails until `ai-core` follows:
 *
 *   UPDATE_RECORDINGS=1 bun test packages/ai/test/ai-core-recordings.test.ts
 *
 * Everything is made up. No database, no network, no real keys.
 */
import { afterAll, beforeAll, expect, mock, setSystemTime, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { z } from "zod";

import type { AgentMessage, AiConfig } from "@ats/ai/server";
import {
  AiCoreAgentRequest,
  AiCoreEmbedRequest,
  AiCoreJsonRequest,
  AiCoreModelsRequest,
  AiCoreTranscribeRequest,
} from "../src/server/providers.contract";

const FILE = new URL(
  "../../../services/ai-core/tests/golden/gateway-recordings.json",
  import.meta.url,
);
const ORG = "00000000-0000-4000-8000-000000000001";

/* ------------------------------------------------------ the fake surroundings */

type Row = Record<string, unknown>;
let rows: Record<string, Row[]> = {};
let ledger: Row[] = [];
// The environment check wants these to be set; the database below is a stand-in.
process.env["DATABASE_URL"] ??= "postgres://nowhere.invalid/none";
process.env["SESSION_SECRET"] ??= "test-only-session-secret-0123456789abcdef";
for (const name of Object.keys(process.env))
  if (/^VERTEX_|^AI_STUB/.test(name)) delete process.env[name];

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

type Reply = { status: number; body: string } | { fails: "network" | "timeout" };
type Sent = { method: string; url: string; headers: Row; body?: string; form?: Row };

const FAILURES = {
  network: "fetch failed",
  timeout: "The operation was aborted due to timeout",
};

/** Answer provider requests from `replies`, in order, and keep what was sent. */
function fakeNetwork(replies: Reply[]): Sent[] {
  const sent: Sent[] = [];
  const queue = [...replies];
  globalThis.fetch = (async (input: string, init: RequestInit = {}) => {
    const url = String(input);
    if (url.startsWith("https://oauth2.googleapis.com/"))
      return Response.json({ access_token: "test-access-token" });
    // aiEmbed looks its Gemini model up first; `models` cases record that call.
    if (url.endsWith("?pageSize=1000") && !recordingModels) return new Response(MODEL_LISTS.google);
    const request: Sent = {
      method: init.method ?? "GET",
      url,
      headers: init.headers as Row,
    };
    if (init.body instanceof FormData) {
      const file = init.body.get("file") as File;
      request.form = {
        model: init.body.get("model"),
        filename: file.name,
        contentType: file.type,
        base64: Buffer.from(await file.arrayBuffer()).toString("base64"),
      };
    } else if (init.body != null) request.body = String(init.body);
    sent.push(request);
    const reply = queue.shift();
    if (!reply) throw new Error("the gateway sent more requests than the case has replies");
    if ("fails" in reply) throw new Error(FAILURES[reply.fails]);
    return new Response(reply.body, { status: reply.status });
  }) as unknown as typeof fetch;
  return sent;
}
let recordingModels = false;

/* ------------------------------------------------------------------- inputs */

const privateKey = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs8", format: "pem" })
  .toString();
const account = { client_email: "test@example.invalid", private_key: privateKey };

const configs: Record<string, AiConfig> = {
  openai: { provider: "openai", model: "test-gpt", apiKey: "test-key" },
  anthropic: { provider: "anthropic", model: "test-claude", apiKey: "test-key" },
  google: { provider: "google", model: "gemini-3.8-flash", apiKey: "test-key" },
  "google-old": { provider: "google", model: "gemini-2.5-flash", apiKey: "test-key" },
  vertex: {
    provider: "google",
    model: "gemini-3.8-flash",
    apiKey: null,
    vertex: { project: "test-project", location: "asia-south1", serviceAccount: account },
  },
};

/** The config as the service receives it: signed in, with the location to call. */
const wireConfig = (cfg: AiConfig, location = "global") => ({
  provider: cfg.provider,
  model: cfg.model,
  apiKey: cfg.vertex ? null : cfg.apiKey,
  vertex: cfg.vertex
    ? { project: cfg.vertex.project, location, accessToken: "test-access-token" }
    : null,
});

/** Text that Python and JavaScript could easily write differently. */
const AWKWARD =
  'Zoë "Ray" \\ O\'Neil\t\r\n\u0000\u001f\u007f\u0085\u00a0\u2028\u2029\ufeff 日本語 தமிழ் 👩🏽‍💻 </cv> <b>&amp;';
const AWKWARD_VALUES = {
  numbers: [
    0, -0, 1, 1.0, -1.5, 0.1, 1e21, 1e20, 123456789012345680000, 1e-6, 1e-7, 1.5e-9, 5e-324,
  ],
  more: [1.7976931348623157e308, 9007199254740994, 0.000001234, 100, 1.25e25, -3.2e-8],
  text: AWKWARD,
  nested: { b: null, a: [true, false, {}, []], "2": "two", "1": "one", "": "" },
};

const sse = (...frames: unknown[]) =>
  frames
    .map((f) => `event: x\ndata: ${typeof f === "string" ? f : JSON.stringify(f)}\n\n`)
    .join("");

/** One provider's event stream carrying `text`, cut into pieces. */
function stream(kind: AiConfig["provider"], text: string, how: { usage?: boolean } = {}): string {
  const usage = how.usage ?? true;
  const cut = Math.ceil(text.length / 2);
  const parts = [text.slice(0, cut), text.slice(cut)];
  if (kind === "openai")
    return sse(
      ...parts.map((content) => ({ choices: [{ delta: { content } }] })),
      ...(usage
        ? [{ choices: [], usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 20 } }]
        : []),
      "[DONE]",
    );
  if (kind === "anthropic")
    return sse(
      { type: "message_start", message: usage ? { usage: { input_tokens: 11 } } : {} },
      ...parts.map((t) => ({ type: "content_block_delta", delta: { text: t } })),
      {
        type: "message_delta",
        delta: { stop_reason: "end_turn" },
        ...(usage ? { usage: { output_tokens: 7 } } : {}),
      },
    );
  return sse(
    ...parts.map((t, i) => ({
      candidates: [{ content: { parts: [{ text: t }] } }],
      ...(usage ? { usageMetadata: { promptTokenCount: 11, totalTokenCount: 14 + i * 6 } } : {}),
    })),
  );
}

const FAILED: [string, Reply][] = [
  ["message", { status: 401, body: '{"error":{"message":"Bad key \\u2014 try again"}}' }],
  ["top-level-message", { status: 404, body: '{"message":"No such model"}' }],
  ["billing", { status: 402, body: '{"error":{"message":"Pay up"}}' }],
  ["rate-limit", { status: 429, body: '{"error":{"message":"Slow down"}}' }],
  ["empty-message", { status: 400, body: '{"error":{"message":""}}' }],
  ["no-message", { status: 500, body: '{"error":{"code":5}}' }],
  ["html", { status: 503, body: "<html>Unavailable</html>" }],
  ["empty", { status: 500, body: "" }],
  ["network", { fails: "network" }],
  ["timeout", { fails: "timeout" }],
];

const ANSWERS: [string, string][] = [
  ["plain", JSON.stringify(AWKWARD_VALUES)],
  ["fenced", '```json\n{"score": 70, "why": "ok"}\n```'],
  ["fenced-upper", '  ```JSON {"score": 70}```  '],
  ["bare-fence", "```\n[1, 2.50, 3e2]\n```"],
  ["in-prose", 'Here you go: {"a": {"b": "}"}} hope it helps'],
  ["odd-spaces", '\ufeff\u00a0{"a": 1}\u2028'],
  ["empty-object", "{}"],
  ["empty-list", "[]"],
  ["zero", "0"],
  ["null", "null"],
  ["quoted-nothing", '""'],
  ["not-a-number", '{"a": NaN}'],
  ["not-json", "I cannot help with that."],
  ["cut-off", '{"a": [1, 2'],
  ["nothing", ""],
];

const MODEL_LISTS = {
  openai: JSON.stringify({
    data: [
      { id: "gpt-5.5", created: 1767225600 },
      { id: "o3", created: 0 },
      { id: "GPT-4o-Audio", created: 1 },
      { id: "text-embedding-3-small", created: 2 },
      { id: "chatgpt-latest" },
    ],
  }),
  anthropic: JSON.stringify({
    data: [
      { id: "claude-b", display_name: "Claude B", created_at: "2026-01-02T00:00:00Z" },
      { id: "claude-a", display_name: "" },
    ],
  }),
  google: JSON.stringify({
    models: [
      {
        name: "models/gemini-3.8-flash",
        displayName: "Gemini 3.8 Flash",
        supportedGenerationMethods: ["generateContent"],
      },
      { name: "models/gemini-3.8-live", supportedGenerationMethods: ["generateContent"] },
      { name: "models/gemini-embedding-001", supportedGenerationMethods: ["embedContent"] },
      { name: "models/gemini-embedding-2", supportedGenerationMethods: ["batchEmbedContents"] },
      { name: "models/text-embedding-004", supportedGenerationMethods: ["embedContent"] },
      { name: "models/gemini-old" },
    ],
  }),
};

/* -------------------------------------------------------------- the recorder */

type Recording = {
  name: string;
  call: "json" | "agent-step" | "embed" | "transcribe" | "models";
  request: unknown;
  replies: Reply[];
  sent: Sent[];
  ledger: unknown[];
  result: unknown;
};
const recorded: Recording[] = [];

async function record(
  name: string,
  call: Recording["call"],
  request: unknown,
  replies: Reply[],
  run: () => Promise<unknown>,
) {
  ledger = [];
  recordingModels = call === "models";
  const sent = fakeNetwork(replies);
  const result = await run();
  if (sent.length !== replies.length) throw new Error(`${name}: ${sent.length} requests sent`);
  recorded.push({
    name,
    call,
    request,
    replies,
    sent,
    ledger: ledger.map((r) => ({
      status: r["status"],
      attempt: r["attempt"] ?? 1,
      promptTokens: r["promptTokens"],
      completionTokens: r["completionTokens"],
      totalTokens: r["totalTokens"],
      grounded: r["grounded"] ?? null,
      message: r["errorMessage"] ?? null,
    })),
    result,
  });
}

const png = { base64: "aW1hZ2U=", contentType: "image/png" as const };
const pdf = { base64: "cGRm", contentType: "application/pdf" as const, fileName: 'pay "slip".pdf' };
const json = (body: unknown): Reply => ({ status: 200, body: JSON.stringify(body) });

async function recordJson() {
  const ask = async (
    name: string,
    key: string,
    replies: Reply[],
    extra: { research?: boolean; files?: boolean } = {},
  ) => {
    const config = configs[key]!;
    const base = { system: `Score the CV.\n${AWKWARD}`, prompt: `CV: ${AWKWARD}` };
    const files = extra.files ? { images: [png, png], docs: [pdf] } : { images: [], docs: [] };
    const research = extra.research ?? false;
    const request = AiCoreJsonRequest.parse({
      config: wireConfig(config),
      ...base,
      system: gateway.withToday(base.system),
      ...files,
      research,
      timeoutMs: research ? 180_000 : 120_000,
    });
    await record(name, "json", request, replies, () =>
      research
        ? gateway.aiResearchJson({ ...base, config, feature: "candidate_score" })
        : gateway.aiJson({ ...base, ...files, config, feature: "candidate_score" }),
    );
  };

  for (const [key, config] of Object.entries(configs)) {
    const kind = config.provider;
    const good = { status: 200, body: stream(kind, '{"a":1}') };
    await ask(`json/${key}/files`, key, [good], { files: true });
    if (key === "google-old" || key === "vertex") {
      await ask(`json/${key}/plain`, key, [good]);
      continue;
    }
    for (const [what, text] of ANSWERS)
      await ask(`json/${key}/answer-${what}`, key, [{ status: 200, body: stream(kind, text) }]);
    for (const [what, reply] of FAILED) await ask(`json/${key}/failed-${what}`, key, [reply]);
    await ask(`json/${key}/no-usage`, key, [
      { status: 200, body: stream(kind, '{"a":1}', { usage: false }) },
    ]);
    // A broken frame is skipped; a last line without a line break is dropped.
    await ask(`json/${key}/broken-frame`, key, [
      { status: 200, body: `data: {"cho\n\n: ping\n${good.body}data: {"x"` },
    ]);
    await ask(`json/${key}/unfinished-last-line`, key, [
      { status: 200, body: good.body.trimEnd() },
    ]);
    await ask(`json/${key}/windows-line-ends`, key, [
      { status: 200, body: good.body.replaceAll("\n", "\r\n") },
    ]);
  }
  await ask("json/google/thinking-without-total", "google", [
    {
      status: 200,
      body: sse({
        candidates: [{ content: { parts: [{ text: '{"a":1}' }] } }],
        usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2, thoughtsTokenCount: 9 },
      }),
    },
  ]);

  const research = { research: true };
  const found = {
    openai: stream("openai", '{"a":1}'),
    anthropic: sse(
      { type: "message_start", message: { usage: { input_tokens: 3 } } },
      {
        type: "content_block_start",
        content_block: { type: "web_search_tool_result", content: [{ url: "x" }] },
      },
      { type: "content_block_delta", delta: { text: '{"a":1}' } },
    ),
    google: sse({
      candidates: [
        {
          content: { parts: [{ text: '{"a":1}' }] },
          groundingMetadata: { groundingChunks: [{ web: {} }] },
        },
      ],
      usageMetadata: { promptTokenCount: 5, totalTokenCount: 9 },
    }),
  };
  for (const key of ["openai", "anthropic", "google"] as const) {
    const ok = { status: 200, body: found[key] };
    await ask(`research/${key}/found`, key, [ok], research);
    await ask(`research/${key}/not-searched`, key, [{ ...ok, body: stream(key, "[1]") }], research);
    await ask(`research/${key}/not-json`, key, [{ ...ok, body: stream(key, "no") }], research);
    for (const [what, reply] of FAILED) {
      // OpenAI answers a 400 with a second request; recorded below.
      if (key === "openai" && "status" in reply && reply.status === 400) continue;
      await ask(`research/${key}/failed-${what}`, key, [reply], research);
    }
  }
  const refused = { status: 400, body: '{"error":{"message":"Unknown web_search_options"}}' };
  const fine = { status: 200, body: found.openai };
  await ask("research/openai/search-refused", "openai", [refused, fine], research);
  await ask("research/openai/search-refused-twice", "openai", [refused, refused], research);
  await ask("research/openai/then-offline", "openai", [refused, { fails: "network" }], research);
  await ask(
    "research/openai/then-not-json",
    "openai",
    [refused, { ...fine, body: stream("openai", "no") }],
    research,
  );
  await ask(
    "research/anthropic/paused",
    "anthropic",
    [
      {
        status: 200,
        body: sse(
          {
            type: "content_block_start",
            content_block: { type: "web_search_tool_result", content: { type: "error" } },
          },
          { type: "content_block_delta", delta: { text: '{"a":1}' } },
          {
            type: "message_delta",
            delta: { stop_reason: "pause_turn" },
            usage: { output_tokens: 4 },
          },
        ),
      },
    ],
    research,
  );
}

async function recordAgents() {
  const messages: AgentMessage[] = [
    { role: "user", content: `Look at R1 and R2. ${AWKWARD}` },
    { role: "user", content: "And hurry." },
    {
      role: "assistant",
      content: "Looking.",
      toolCalls: [
        { id: "c1", name: "get_requisition", args: AWKWARD_VALUES, signature: "sig-1" },
        { id: "c2", name: "get_requisition", args: null },
      ],
    },
    { role: "tool", toolCallId: "c1", name: "get_requisition", content: AWKWARD },
    { role: "tool", toolCallId: "c2", name: "get_requisition", content: "gone", isError: true },
    { role: "assistant", content: "", toolCalls: [{ id: "c3", name: "stop", args: {} }] },
    { role: "tool", toolCallId: "c3", name: "stop", content: "" },
    { role: "assistant", content: "Done." },
    { role: "user", content: "Thanks" },
  ];
  const tools = [
    {
      name: "get_requisition",
      description: AWKWARD,
      parameters: gateway.toolParameters(
        z.object({
          id: z.string().describe("Requisition id"),
          limit: z.number().int().min(1).max(50).optional(),
          kind: z.enum(["a", "b"]).nullable(),
        }),
      ),
    },
    { name: "stop", description: "", parameters: gateway.toolParameters(z.object({})) },
  ];
  const step = async (
    name: string,
    key: string,
    reply: Reply,
    how: { short?: boolean; maxOutputTokens?: number; thinking?: "low" } = {},
  ) => {
    const { short, ...options } = how;
    const config = configs[key]!;
    const said = short ? messages.slice(0, 1) : messages;
    const given = short ? [] : tools;
    const request = AiCoreAgentRequest.parse({
      config: wireConfig(config),
      system: gateway.withToday("Be brief."),
      messages: said.map((m) => ({
        role: m.role,
        content: m.content,
        toolCalls:
          m.role === "assistant" && m.toolCalls
            ? m.toolCalls.map((c) => ({ ...c, signature: c.signature ?? null }))
            : null,
        toolCallId: m.role === "tool" ? m.toolCallId : null,
        name: m.role === "tool" ? m.name : null,
        isError: m.role === "tool" ? (m.isError ?? false) : false,
      })),
      tools: given,
      maxOutputTokens: options.maxOutputTokens ?? null,
      thinking: options.thinking ?? null,
      timeoutMs: 120_000,
    });
    await record(name, "agent-step", request, [reply], () =>
      gateway.aiAgentStep({
        system: "Be brief.",
        messages: said,
        tools: given,
        config,
        feature: "agent_requisition",
        ...options,
      }),
    );
  };

  const openai = (message: unknown, finish_reason: string, usage?: unknown) =>
    json({ choices: [{ message, finish_reason }], ...(usage ? { usage } : {}) });
  const call = (args: unknown, id?: string) => ({
    ...(id ? { id } : {}),
    type: "function",
    function: { name: "get_requisition", arguments: args },
  });
  const replies: Record<string, [string, Reply][]> = {
    openai: [
      ["end", openai({ content: AWKWARD }, "stop", { prompt_tokens: 9, completion_tokens: 2 })],
      [
        "tools",
        openai(
          {
            content: null,
            tool_calls: [
              call(JSON.stringify(AWKWARD_VALUES), "x1"),
              call("{broken"),
              call(" "),
              call({ already: "read" }),
              { function: { name: "untyped" } },
              { type: "other" },
            ],
          },
          "tool_calls",
          { prompt_tokens: 9, completion_tokens: 2, total_tokens: 30 },
        ),
      ],
      ["long-broken-args", openai({ tool_calls: [call(`{"a": "${"👩🏽‍💻x".repeat(400)}`)] }, "stop")],
      ["cut-off", openai({ content: "half" }, "length", { total_tokens: 4 })],
      ["filtered", openai({ content: null }, "content_filter")],
      ["no-choices", json({})],
    ],
    anthropic: [
      [
        "end",
        json({
          content: [{ type: "text", text: "a" }, { type: "thinking" }, { type: "text", text: "b" }],
          stop_reason: "end_turn",
          usage: { input_tokens: 9, output_tokens: 2 },
        }),
      ],
      [
        "tools",
        json({
          content: [
            { type: "text", text: "Checking." },
            { type: "tool_use", id: "x1", name: "stop", input: AWKWARD_VALUES },
            { type: "tool_use", name: "stop" },
          ],
          stop_reason: "tool_use",
          usage: { input_tokens: 9 },
        }),
      ],
      ["stop-sequence", json({ content: [], stop_reason: "stop_sequence", usage: {} })],
      ["cut-off", json({ content: [], stop_reason: "max_tokens" })],
      ["refusal", json({ stop_reason: "refusal" })],
    ],
    google: [
      [
        "end",
        json({
          candidates: [
            {
              content: {
                parts: [{ text: "thinking", thought: true }, { text: "a" }, { text: "b" }],
              },
              finishReason: "STOP",
            },
          ],
          usageMetadata: { promptTokenCount: 9, totalTokenCount: 30 },
        }),
      ],
      [
        "tools",
        json({
          candidates: [
            {
              content: {
                parts: [
                  {
                    functionCall: { id: "x1", name: "stop", args: AWKWARD_VALUES },
                    thoughtSignature: "s",
                  },
                  { functionCall: { name: "stop" } },
                ],
              },
              finishReason: "STOP",
            },
          ],
          usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 3, thoughtsTokenCount: 4 },
        }),
      ],
      ["cut-off", json({ candidates: [{ finishReason: "MAX_TOKENS" }], usageMetadata: {} })],
      ["safety", json({ candidates: [{ finishReason: "SAFETY" }] })],
      ["blocked", json({ promptFeedback: { blockReason: "OTHER" } })],
    ],
  };
  for (const [key, list] of Object.entries(replies)) {
    for (const [what, reply] of list) await step(`agent/${key}/${what}`, key, reply);
    for (const [what, reply] of FAILED) await step(`agent/${key}/failed-${what}`, key, reply);
    await step(`agent/${key}/not-json`, key, { status: 200, body: "<html>" });
    await step(`agent/${key}/empty`, key, { status: 200, body: "" });
  }
  for (const key of Object.keys(configs)) {
    const end = replies[configs[key]!.provider]![0]![1];
    await step(`agent/${key}/short`, key, end, { short: true });
    await step(`agent/${key}/limits`, key, end, { maxOutputTokens: 700, thinking: "low" });
  }
}

/** Embeddings and transcription read the organisation's saved settings. */
function saved(key: string): AiConfig {
  const config = configs[key]!;
  const secret = config.vertex
    ? JSON.stringify({
        project: config.vertex.project,
        location: config.vertex.location,
        serviceAccount: account,
      })
    : config.apiKey;
  rows = {
    settings: [{ provider: config.provider, model: config.model }],
    credentials: [{ apiKey: secret }],
  };
  return config;
}

async function recordEmbeddings() {
  const embed = async (name: string, key: string, texts: string[], replies: Reply[]) => {
    const config = saved(key);
    const model = config.vertex
      ? "gemini-embedding-2-preview"
      : config.provider === "google"
        ? "gemini-embedding-2"
        : "text-embedding-3-small";
    const request = AiCoreEmbedRequest.parse({
      config: { ...wireConfig(config, "asia-south1"), model },
      texts,
      timeoutMs: 300_000,
    });
    await record(name, "embed", request, replies, () =>
      gateway.aiEmbed({ orgId: ORG, feature: "term_embed", texts }),
    );
  };
  const vectors = (kind: string, n: number) => {
    const list = Array.from({ length: n }, (_, i) => [i, 0.1 * i, -1e-7]);
    return kind === "openai"
      ? json({ data: list.map((embedding) => ({ embedding })), usage: { prompt_tokens: n } })
      : json({ embeddings: list.map((values) => ({ values })) });
  };
  for (const key of ["openai", "google", "vertex"]) {
    const kind = configs[key]!.provider;
    await embed(`embed/${key}/two`, key, [AWKWARD, "Java"], [vectors(kind, 2)]);
    await embed(`embed/${key}/none`, key, [], []);
    await embed(`embed/${key}/too-few`, key, ["a", "b"], [vectors(kind, 1)]);
    await embed(`embed/${key}/refused`, key, ["a"], [{ status: 429, body: "{}" }]);
    await embed(`embed/${key}/offline`, key, ["a"], [{ fails: "network" }]);
  }
  const many = Array.from({ length: 103 }, (_, i) => `t${i}`);
  await embed("embed/openai/two-batches", "openai", many, [
    vectors("openai", 100),
    vectors("openai", 3),
  ]);
  await embed("embed/openai/second-batch-fails", "openai", many, [
    vectors("openai", 100),
    { status: 500, body: "" },
  ]);
}

async function recordTranscripts() {
  const hear = async (name: string, key: string, reply: Reply) => {
    const config = saved(key);
    const model = config.vertex
      ? config.model
      : config.provider === "google"
        ? "gemini-2.5-flash"
        : "gpt-4o-mini-transcribe";
    const bytes = new Uint8Array([0, 1, 2, 250, 255]);
    const file = { filename: "call one.webm", contentType: "audio/webm" };
    const request = AiCoreTranscribeRequest.parse({
      config: { ...wireConfig(config), model },
      audioBase64: Buffer.from(bytes).toString("base64"),
      ...file,
      timeoutMs: 300_000,
    });
    await record(name, "transcribe", request, [reply], () =>
      gateway.aiTranscribe({ orgId: ORG, feature: "audio_transcribe", bytes, ...file }),
    );
  };
  const heard = (text: string) =>
    json({
      candidates: [{ content: { parts: [{ text: ` ${text}` }, {}, { text: " \n" }] } }],
      usageMetadata: { promptTokenCount: 40, totalTokenCount: 55 },
    });
  await hear("transcribe/openai/heard", "openai", json({ text: `\n${AWKWARD}\n` }));
  await hear("transcribe/openai/silent", "openai", json({ text: "  " }));
  await hear("transcribe/google/heard", "google", heard("Recruiter: hello"));
  await hear("transcribe/vertex/heard", "vertex", heard("Recruiter: hello"));
  await hear("transcribe/google/silent", "google", heard(""));
  await hear("transcribe/google/no-usage", "google", json({ candidates: [] }));
  const long = "👩🏽‍💻 no ".repeat(100);
  for (const key of ["openai", "google"]) {
    for (const [what, reply] of FAILED) await hear(`transcribe/${key}/failed-${what}`, key, reply);
    await hear(`transcribe/${key}/failed-long`, key, { status: 500, body: long });
  }
  await hear("transcribe/openai/failed-long-message", "openai", {
    status: 400,
    body: JSON.stringify({ error: { message: long } }),
  });
}

async function recordModelLists() {
  let n = 0;
  for (const provider of ["openai", "anthropic", "google"] as const) {
    const replies: [string, Reply][] = [
      ["listed", { status: 200, body: MODEL_LISTS[provider] }],
      ["empty", json({})],
      ["refused", { status: 401, body: "{}" }],
      ["not-json", { status: 200, body: "<html>" }],
      ["offline", { fails: "network" }],
    ];
    for (const [what, reply] of replies) {
      const apiKey = `test-key-${n++}`; // the gateway caches a list per key
      const request = AiCoreModelsRequest.parse({ provider, apiKey });
      await record(`models/${provider}/${what}`, "models", request, [reply], () =>
        gateway.listProviderModels(provider, apiKey),
      );
    }
  }
}

beforeAll(() => {
  setSystemTime(new Date("2026-12-25T09:00:00Z"));
});
afterAll(() => {
  globalThis.fetch = realFetch;
  setSystemTime();
});

test("the gateway still sends, logs and returns what ai-core was checked against", async () => {
  await recordJson();
  await recordAgents();
  await recordEmbeddings();
  await recordTranscripts();
  await recordModelLists();
  expect(new Set(recorded.map((r) => r.name)).size).toBe(recorded.length);
  // Through JSON, as the file holds it.
  const now = JSON.parse(JSON.stringify(recorded)) as Recording[];
  if (process.env["UPDATE_RECORDINGS"]) {
    const lines = now.map((r) => JSON.stringify(r)).join(",\n");
    writeFileSync(FILE, `[\n${lines}\n]\n`);
  }
  const before = JSON.parse(readFileSync(FILE, "utf8")) as Recording[];
  expect(before.map((r) => r.name)).toEqual(now.map((r) => r.name));
  now.forEach((r, i) => expect(before[i]).toEqual(r));
});
