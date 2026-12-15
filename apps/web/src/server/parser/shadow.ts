/**
 * The parser service caller (Phase 9b shadow, Phase 9c "on").
 *
 * Shadow: after the TS parse completes, fire the same payload at the Python
 * parser service and log the diff. The TS result is the one served — this
 * never blocks, never throws into the caller, and never replaces the live path.
 *
 * On (PARSER_SERVICE_MODE=on, see ../service-mode.ts): the service's text is
 * served. The TS text is still computed first and is served instead on any
 * error, timeout or contract-validation failure, with a `parser.service_fallback`
 * line carrying the reason and this process's fallback count. The diff is
 * logged exactly as in shadow mode.
 *
 * The call goes through serviceFetch (@ats/security/server): safeFetch's
 * guards, with private-network addresses allowed only for the origin that
 * PARSER_SHADOW_URL configures (deployment configuration, never user input).
 *
 * Auth (Phase 9a mechanism): `Authorization: Bearer <token>` where the token
 * is the `parser` row of `service_tokens` (serviceTokenFor). It is NOT the
 * real worker's PARSER_TOKEN — the service has its own credential.
 * No stored token → shadow stays off; "on" falls back to TS.
 *
 * Request identity (9c B.6): `x-org-id` and `x-request-id` (../service-identity).
 * The org is the one std attachmentText's caller passed (its `orgId` argument,
 * through the std-ports hooks — parseOrgId below), else the one in scope for
 * the work: the request's tenant scope (withOrg), else the agent run's. With
 * none, shadow makes no call (`parser.shadow_skipped`) and "on" falls back to
 * TS (`no_org`).
 *
 * Logging: field names, lengths, a boolean, a reason code and timings ONLY.
 * Never document content, extracted text, the filename, or a hash of any of
 * them (erasure, plan rule 7 — the diff log must not become a copy or
 * fingerprint of the corpus). `firstDiffAt` is a character offset, a number.
 */
import { log } from "@ats/observability/server";
import { serviceFetch } from "@ats/security/server";

import { ParserShadowResponse } from "../../lib/parser-shadow.contract";
import { serviceIdentityHeaders } from "../service-identity";
import { countFallback, serviceConfig } from "../service-mode";

const TIMEOUT_MS = 45_000;

export type ShadowDiff = {
  filenameLen: number;
  bytes: number;
  tsChars: number;
  pyChars: number;
  equal: boolean;
  /** Offset of the first differing character; -1 when equal. */
  firstDiffAt: number;
  ms: number;
};

/** The service fetch (serviceFetch by default; injectable for tests). */
export type ServiceFetch = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: Uint8Array;
    timeoutMs: number;
  },
) => Promise<Response>;

export type ShadowDeps = {
  token?: () => Promise<string | null>;
  /** The org the parse is for (default: the org in scope, see the header note). */
  orgId?: () => Promise<string | null | undefined>;
  fetch?: ServiceFetch;
};

async function defaultToken(): Promise<string | null> {
  const { serviceTokenFor } = await import("../internal-ai.server");
  return serviceTokenFor("parser");
}

async function defaultOrgId(): Promise<string | null | undefined> {
  const { currentOrgId } = await import("../org-scope");
  const { currentAgentRun } = await import("@ats/ai/server");
  return currentOrgId() ?? currentAgentRun()?.orgId;
}

/**
 * The org lookup for one parse: the org id the caller of attachmentText gave
 * (explicit, it wins), else the org in scope. The std-ports hooks pass this
 * as `deps.orgId`.
 */
export function parseOrgId(explicit?: string | null): () => Promise<string | null | undefined> {
  return async () => explicit || (await defaultOrgId());
}

function firstDiff(a: string, b: string): number {
  if (a === b) return -1;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a.charCodeAt(i) !== b.charCodeAt(i)) return i;
  return n;
}

/** The logged diff: numbers and booleans only, by construction. */
export function buildShadowDiff(
  filename: string,
  bytes: Uint8Array,
  tsResult: string,
  pyText: string,
  ms: number,
): ShadowDiff {
  const at = firstDiff(tsResult, pyText);
  return {
    filenameLen: filename.length,
    bytes: bytes.byteLength,
    tsChars: tsResult.length,
    pyChars: pyText.length,
    equal: at === -1,
    firstDiffAt: at,
    ms,
  };
}

function logDiff(diff: ShadowDiff): void {
  if (diff.equal) log.info("parser.shadow_match", diff);
  else log.warn("parser.shadow_diff", diff);
}

/** POST the document with the worker's exact wire. Throws on a network failure. */
function postParse(
  url: string,
  token: string,
  identity: Record<string, string>,
  filename: string,
  bytes: Uint8Array,
  deps: ShadowDeps,
): Promise<Response> {
  const fetcher: ServiceFetch = deps.fetch ?? (serviceFetch as unknown as ServiceFetch);
  return fetcher(`${url}/parse`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      ...identity,
      "content-type": "application/octet-stream",
      "x-file-name": encodeURIComponent(filename.slice(0, 300)),
    },
    body: bytes,
    timeoutMs: TIMEOUT_MS,
  });
}

export async function shadowParseCompare(
  filename: string,
  bytes: Uint8Array,
  tsResult: string,
  deps: ShadowDeps = {},
): Promise<void> {
  const { url } = serviceConfig("parser");
  if (!url || !bytes.byteLength) return;
  const started = Date.now();
  try {
    const token = await (deps.token ?? defaultToken)();
    if (!token) return;
    const identity = serviceIdentityHeaders(await (deps.orgId ?? defaultOrgId)());
    if (!identity) {
      log.info("parser.shadow_skipped", { reason: "no_org", filenameLen: filename.length });
      return;
    }
    const res = await postParse(url, token, identity, filename, bytes, deps);
    if (!res.ok) {
      log.warn("parser.shadow_unavailable", {
        status: res.status,
        filenameLen: filename.length,
      });
      return;
    }
    const out = (await res.json()) as { text?: unknown };
    const pyText = typeof out.text === "string" ? out.text : "";
    logDiff(buildShadowDiff(filename, bytes, tsResult, pyText, Date.now() - started));
  } catch (e) {
    // Error name only: a message could echo a header or URL.
    log.warn("parser.shadow_unavailable", {
      error: e instanceof Error ? e.name : "unknown",
      filenameLen: filename.length,
    });
  }
}

export type FallbackReason = "no_token" | "no_org" | "status" | "contract" | "timeout" | "error";

function fallback(
  reason: FallbackReason,
  filename: string,
  extra: { status?: number; error?: string } = {},
): void {
  log.warn("parser.service_fallback", {
    reason,
    ...extra,
    filenameLen: filename.length,
    fallbacks: countFallback("parser"),
  });
}

/**
 * "On" mode: the text to serve. The service's text when the call succeeds
 * and its response passes the contract; otherwise the TS text, with the
 * fallback logged. Never throws. Outside "on" it returns the TS text without
 * a call.
 */
export async function parseServe(
  filename: string,
  bytes: Uint8Array,
  tsResult: string,
  deps: ShadowDeps = {},
): Promise<string> {
  const { mode, url } = serviceConfig("parser");
  if (mode !== "on" || !url || !bytes.byteLength) return tsResult;
  const started = Date.now();
  try {
    const token = await (deps.token ?? defaultToken)();
    if (!token) {
      fallback("no_token", filename);
      return tsResult;
    }
    const identity = serviceIdentityHeaders(await (deps.orgId ?? defaultOrgId)());
    if (!identity) {
      fallback("no_org", filename);
      return tsResult;
    }
    const res = await postParse(url, token, identity, filename, bytes, deps);
    if (!res.ok) {
      fallback("status", filename, { status: res.status });
      return tsResult;
    }
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      fallback("contract", filename);
      return tsResult;
    }
    const parsed = ParserShadowResponse.safeParse(body);
    if (!parsed.success) {
      fallback("contract", filename);
      return tsResult;
    }
    logDiff(buildShadowDiff(filename, bytes, tsResult, parsed.data.text, Date.now() - started));
    return parsed.data.text;
  } catch (e) {
    // Error name only: a message could echo a header or URL.
    const name = e instanceof Error ? e.name : "unknown";
    fallback(name === "TimeoutError" || name === "AbortError" ? "timeout" : "error", filename, {
      error: name,
    });
    return tsResult;
  }
}
