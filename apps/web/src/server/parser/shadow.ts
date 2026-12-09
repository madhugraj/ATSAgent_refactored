/**
 * Phase 9b shadow mode for the parser: after the TS parse completes, fire
 * the same payload at the Python shadow service and log the diff. The TS
 * result is always the one served — this never blocks, never throws into the
 * caller, and never replaces the live path.
 *
 * The fetch is a raw fetch, not safeFetch, for the documented reason of
 * src/server/parser/client.ts:7 — the URL is deployment configuration
 * (PARSER_SHADOW_URL, cluster-internal), never user input.
 *
 * Auth (Phase 9a mechanism): `Authorization: Bearer <token>` where the token
 * is the `parser` row of `service_tokens` (serviceTokenFor). It is NOT the
 * real worker's PARSER_TOKEN — the shadow service has its own credential.
 * No stored token → the shadow stays off.
 *
 * Logging: field names, lengths, a boolean and timings ONLY. Never document
 * content, extracted text, the filename, or a hash of any of them (erasure,
 * plan rule 7 — the diff log must not become a copy or fingerprint of the
 * corpus). `firstDiffAt` is a character offset, a number.
 */
import { log } from "@ats/observability/server";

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

export type ShadowDeps = { token?: () => Promise<string | null> };

async function defaultToken(): Promise<string | null> {
  const { serviceTokenFor } = await import("../internal-ai.server");
  return serviceTokenFor("parser");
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

export async function shadowParseCompare(
  filename: string,
  bytes: Uint8Array,
  tsResult: string,
  deps: ShadowDeps = {},
): Promise<void> {
  const url = process.env["PARSER_SHADOW_URL"];
  if (!url || !bytes.byteLength) return;
  const started = Date.now();
  try {
    const token = await (deps.token ?? defaultToken)();
    if (!token) return;
    const res = await fetch(`${url}/parse`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/octet-stream",
        "x-file-name": encodeURIComponent(filename.slice(0, 300)),
      },
      body: bytes as unknown as BodyInit,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) {
      log.warn("parser.shadow_unavailable", {
        status: res.status,
        filenameLen: filename.length,
      });
      return;
    }
    const out = (await res.json()) as { text?: unknown };
    const pyText = typeof out.text === "string" ? out.text : "";
    const diff = buildShadowDiff(filename, bytes, tsResult, pyText, Date.now() - started);
    if (diff.equal) log.info("parser.shadow_match", diff);
    else log.warn("parser.shadow_diff", diff);
  } catch (e) {
    // Error name only: a message could echo a header or URL.
    log.warn("parser.shadow_unavailable", {
      error: e instanceof Error ? e.name : "unknown",
      filenameLen: filename.length,
    });
  }
}
