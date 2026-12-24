/**
 * The gateway's way into `services/ai-core`, the Python service that sends a
 * call to the AI provider (docs/refactor/python-ai-migration-plan.md, stage 1).
 *
 * Off unless the deployment sets both:
 *   AI_CORE_URL       where the service is
 *   AI_CORE_FEATURES  which features use it: slugs from AI_FEATURES separated
 *                     by commas, or "all". Empty means none. "model_list" is
 *                     the settings page's list of models.
 *
 * The rule that shapes this file: a call that may have reached a provider is
 * never sent again by the TypeScript path, or the organisation pays twice. So
 * the answer is one of three things:
 *   - null: nothing was sent, use the TypeScript path;
 *   - the service's reply;
 *   - a failure, when the call was handed over and no usable reply came back.
 *
 * The request holds the organisation's key: nothing here logs a request, a
 * reply or an error's text.
 */
import type { z } from "zod";

import { log } from "@ats/observability/server";
import { isConnectFailure, serviceFetch } from "@ats/security/server";

import type { AiCoreJsonReply } from "./providers.contract";

/** Headers that identify the app and the organisation, or null when it cannot. */
type Connect = (orgId: string) => Promise<Record<string, string> | null>;
type Fetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; timeoutMs: number },
) => Promise<Response>;

let port: { connect: Connect; fetch: Fetch } | null = null;

/** The app registers how to sign in to the service (apps/web/src/ai-core-port.server.ts). */
export function registerAiCorePort(connect: Connect, fetch: Fetch = serviceFetch): void {
  port = { connect, fetch };
}

export type AiCoreAttempt = z.infer<typeof AiCoreJsonReply>["attempts"][number];
export type AiCoreFailure = {
  ok: false;
  status: number;
  message: string;
  attempts: AiCoreAttempt[];
};
type Outcome = Omit<AiCoreFailure, "ok" | "message"> & { ok: boolean; message: string | null };

/** How much longer than the service's own time limit the gateway waits for it. */
const MARGIN_MS = 15_000;

/** Answers the service gives before it contacts a provider (services/ai-core/app/main.py). */
const REFUSED = new Set([400, 401, 404, 405, 413, 422]);

export function aiCoreServes(feature: string): boolean {
  if (!process.env["AI_CORE_URL"]) return false;
  const on = (process.env["AI_CORE_FEATURES"] ?? "").split(",").map((f) => f.trim());
  return on.includes("all") || on.includes(feature);
}

/** True only when the request cannot have left: no address, or no connection. */
function neverSent(e: unknown): boolean {
  if ((e as { syscall?: unknown } | null)?.syscall === "getaddrinfo") return true;
  // A socket already in use can also end in ETIMEDOUT, after the request went out.
  const code = (e as { cause?: { code?: unknown } } | null)?.cause?.code;
  return code !== "ETIMEDOUT" && isConnectFailure(e);
}

export async function callAiCore<T extends Outcome>(opts: {
  path: string;
  feature: string;
  orgId: string | null | undefined;
  /** The most time the service itself can take; the gateway waits a little longer. */
  timeoutMs: number;
  /** Built only when the service will be called. */
  body: () => Promise<object>;
  reply: z.ZodType<T>;
}): Promise<(T & { ok: true }) | AiCoreFailure | null> {
  if (!aiCoreServes(opts.feature)) return null;
  const about = { feature: opts.feature, ...(opts.orgId ? { org_id: opts.orgId } : {}) };
  const fallBack = (reason: string, status?: number) => {
    log.warn("ai_core.fallback", { ...about, reason, ...(status ? { status } : {}) });
    return null;
  };

  let body: string;
  let headers: Record<string, string> | null;
  if (!port) return fallBack("not_wired");
  if (!opts.orgId) return fallBack("no_org");
  try {
    headers = await port.connect(opts.orgId);
    if (!headers) return fallBack("no_token");
    body = JSON.stringify(await opts.body());
  } catch {
    return fallBack("not_ready");
  }

  const startedAt = Date.now();
  const failed = (reason: string, message: string, status?: number): AiCoreFailure => {
    log.error("ai_core.failed", { ...about, reason, ...(status ? { status } : {}) });
    const attempt: AiCoreAttempt = {
      status: "error",
      attempt: 1,
      durationMs: Date.now() - startedAt,
      usage: null,
      grounded: null,
      message,
    };
    return { ok: false, status: 502, message, attempts: [attempt] };
  };

  let res: Response;
  try {
    res = await port.fetch(`${process.env["AI_CORE_URL"]!.replace(/\/+$/, "")}${opts.path}`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body,
      timeoutMs: opts.timeoutMs + MARGIN_MS,
    });
  } catch (e) {
    if (neverSent(e)) return fallBack("unreachable");
    return failed("no_reply", "AI request failed: no reply arrived.");
  }
  if (REFUSED.has(res.status)) return fallBack("refused", res.status);
  if (!res.ok) return failed("status", "AI request failed: no usable reply arrived.", res.status);
  const reply = opts.reply.safeParse(await res.json().catch(() => null));
  if (!reply.success) return failed("contract", "AI request failed: no usable reply arrived.");
  const out = reply.data;
  if (out.ok) return { ...out, ok: true };
  const { status, attempts } = out;
  return { ok: false, status, message: out.message ?? `AI request failed (${status}).`, attempts };
}
