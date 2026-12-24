/**
 * How an agent reasons between tool calls: what the model reads each turn, and
 * what happens after an answer without a tool call. Two implementations:
 * TypeScript (here) and, for the agents switched over, `services/agents`
 * (Python; docs/refactor/python-ai-migration-plan.md, stage 2).
 *
 * Python is used only when the deployment sets both AGENTS_SERVICE_URL and
 * AGENTS_IN_PYTHON (agent types separated by commas; empty means none).
 *
 * Both steps are questions without side effects, so whenever the service
 * cannot answer, or answers something the runtime does not accept, the
 * TypeScript answer is used and nothing is lost or paid for twice. The model
 * call, tools, approvals, limits and audit stay in the runtime.
 *
 * Instructions are part of an agent's audited manifest. Until the TypeScript
 * copy is removed, a turn runs on Python's instructions only when they are the
 * registered ones, word for word.
 */
import type { z } from "zod";

import { INJECTION_RULES, type AgentMessage, type AgentStopReason } from "@/lib/ai-gateway.server";
import {
  AgentNextReply,
  AgentPrepareReply,
  type AgentNextRequest,
  type AgentPrepareRequest,
} from "@/lib/agent-reasoning.contract";
import { serviceFetch } from "@ats/security/server";
import { log } from "../log";
import { serviceIdentityHeaders } from "../service-identity";
import { RUNTIME_RULES } from "./manifest.server";
import type { AgentDefinition } from "./registry";

/* -------------------------------------------------------------- TypeScript */

/**
 * What the model re-reads each turn (pure; unit-tested): the run's own record
 * keeps everything, but tool results older than the last `keep` messages are
 * shortened — a long run's cost no longer grows with every earlier result.
 * Untrusted fences stay intact around what is kept.
 */
export function compactForModel(transcript: AgentMessage[], keep = 8, max = 700): AgentMessage[] {
  const cut = transcript.length - keep;
  return transcript.map((m, i) => {
    if (i >= cut || m.role !== "tool" || m.content.length <= max) return m;
    const note = `\n[… shortened: ${m.content.length - max} more characters are in the run trail]`;
    const fenced = FENCED.exec(m.content);
    const content = fenced
      ? `${fenced[1]}${fenced[2]!.slice(0, max)}${note}${fenced[3]}`
      : `${m.content.slice(0, max)}${note}`;
    return { ...m, content };
  });
}
const FENCED = /^(<untrusted_data[^>]*>\n)([\s\S]*)(\n<\/untrusted_data>)$/;

/** Said to the model once when its reply was cut off at the output limit without a tool call. */
export const CUT_OFF_NUDGE =
  "Your last reply was cut off at the length limit before you did anything. Do not think out loud or repeat your reasoning: call the next tool now, or, if you are finished, reply with a short summary.";
export const CUT_OFF_MESSAGE =
  "The agent's replies were cut off at the length limit twice without acting. Try again; if it repeats, the agent's instructions need a look.";

/* ------------------------------------------------------------------ Python */

type Fetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; timeoutMs: number },
) => Promise<Response>;

/** The token and fetch, injectable for tests. */
export type ReasoningDeps = { token?: () => Promise<string | null>; fetch?: Fetch };
let deps: ReasoningDeps = {};
export function setReasoningDeps(next: ReasoningDeps): void {
  deps = next;
}

const TIMEOUT_MS = 5_000;
const RULES = `${INJECTION_RULES}\n\n${RUNTIME_RULES}`;

export function reasonsInPython(type: string): boolean {
  if (!process.env["AGENTS_SERVICE_URL"]) return false;
  const on = (process.env["AGENTS_IN_PYTHON"] ?? "").split(",").map((t) => t.trim());
  return on.includes(type);
}

/** Reasons and names only: an error's text or a reply could hold a run's content. */
function keepTypeScript(def: AgentDefinition, step: string, reason: string, status?: number) {
  log.warn("agents.reasoning_fallback", {
    agent_type: def.type,
    version: def.version,
    step,
    reason,
    ...(status ? { status } : {}),
  });
  return null;
}

async function ask<T>(
  def: AgentDefinition,
  orgId: string,
  step: "prepare" | "next",
  body: object,
  reply: z.ZodType<T>,
): Promise<T | null> {
  try {
    const token = await (deps.token ?? defaultToken)();
    if (!token) return keepTypeScript(def, step, "no_token");
    const identity = serviceIdentityHeaders(orgId);
    if (!identity) return keepTypeScript(def, step, "no_org");
    const fetcher = deps.fetch ?? (serviceFetch as Fetch);
    const base = process.env["AGENTS_SERVICE_URL"]!.replace(/\/+$/, "");
    const res = await fetcher(`${base}/v1/${step}`, {
      method: "POST",
      headers: {
        ...identity,
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
      timeoutMs: TIMEOUT_MS,
    });
    if (!res.ok) return keepTypeScript(def, step, "status", res.status);
    const parsed = reply.safeParse(await res.json());
    return parsed.success ? parsed.data : keepTypeScript(def, step, "contract");
  } catch {
    return keepTypeScript(def, step, "unreachable");
  }
}

async function defaultToken(): Promise<string | null> {
  const { serviceTokenFor } = await import("../internal-ai.server");
  return serviceTokenFor("agents");
}

/**
 * The transcript with Python's shorter tool results put in, or null when one
 * of them is not simply an old tool result made shorter: untrusted text must
 * stay inside its fence, and nothing else in the run may change.
 */
function withShortened(
  transcript: AgentMessage[],
  shortened: z.infer<typeof AgentPrepareReply>["shortened"],
): AgentMessage[] | null {
  const out = [...transcript];
  for (const { index, content } of shortened) {
    const old = transcript[index];
    if (old?.role !== "tool" || out[index] !== old) return null;
    // The note about what was cut can make a result just over the limit a little longer.
    if (content.length > old.content.length + 100) return null;
    const fence = FENCED.exec(old.content);
    if (fence) {
      const now = FENCED.exec(content);
      if (now?.[1] !== fence[1] || /<\/?untrusted_data/i.test(now![2]!)) return null;
    }
    out[index] = { ...old, content };
  }
  return out;
}

/** What the model reads this turn. `context` is organisation text already in its fence. */
export async function prepareTurn(
  def: AgentDefinition,
  orgId: string,
  transcript: AgentMessage[],
  context: string | null,
): Promise<{ system: string; messages: AgentMessage[] }> {
  const system = `${RULES}\n\n${def.system}${context === null ? "" : `\n\n${context}`}`;
  if (reasonsInPython(def.type)) {
    const request: z.input<typeof AgentPrepareRequest> = {
      agent: def.type,
      version: def.version,
      rules: RULES,
      context,
      messages: transcript.map((m) => ({ role: m.role, content: m.content })),
    };
    const reply = await ask(def, orgId, "prepare", request, AgentPrepareReply);
    if (reply) {
      const messages = withShortened(transcript, reply.shortened);
      if (reply.system !== system || (reply.thinking ?? undefined) !== def.thinking)
        keepTypeScript(def, "prepare", "other_instructions");
      else if (!messages) keepTypeScript(def, "prepare", "unsafe_history");
      else return { system: reply.system, messages };
    }
  }
  return { system, messages: compactForModel(transcript) };
}

export type NextMove =
  { move: "finish" } | { move: "nudge"; message: string } | { move: "give_up"; message: string };

/**
 * After an answer that called no tool. Cut off at the output limit is not an
 * answer (a real run thought aloud until it ran out, never called its tool and
 * was marked done with the fragment as its summary): nudge once, then stop with
 * the reason instead of a false "done".
 */
export async function nextMove(
  def: AgentDefinition,
  orgId: string,
  stopReason: AgentStopReason,
  transcript: AgentMessage[],
): Promise<NextMove> {
  const nudged = transcript.some((m) => m.role === "user" && m.content === CUT_OFF_NUDGE);
  if (reasonsInPython(def.type)) {
    const request: z.input<typeof AgentNextRequest> = {
      agent: def.type,
      version: def.version,
      stopReason,
      nudged,
    };
    const reply = await ask(def, orgId, "next", request, AgentNextReply);
    // A cut-off reply is never "done", whatever the service says.
    if (reply?.move === "finish" && stopReason !== "max_tokens") return { move: "finish" };
    // A run is nudged once, and by this exact text: it is how a second time is recognised.
    if (reply?.move === "nudge" && !nudged && reply.message === CUT_OFF_NUDGE)
      return { move: "nudge", message: reply.message };
    if (reply?.move === "give_up" && reply.message)
      return { move: "give_up", message: reply.message };
    if (reply) keepTypeScript(def, "next", "unexpected_move");
  }
  if (stopReason !== "max_tokens") return { move: "finish" };
  return nudged
    ? { move: "give_up", message: CUT_OFF_MESSAGE }
    : { move: "nudge", message: CUT_OFF_NUDGE };
}
