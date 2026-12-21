/**
 * The matching-ml service caller (Phase 9b shadow, Phase 9c "on").
 *
 * Shadow: after scoreCandidate's deterministic arithmetic completes, fire the
 * derived features at the matching-ml service and log the per-score diff. The
 * TS result is the one served — fire-and-forget, never blocks, never throws
 * into the caller.
 *
 * On (MATCHING_SERVICE_MODE=on, see ../service-mode.ts): the service's seven
 * scores are served. matching-ml returns scores only; the risk flags, gates,
 * shortlist and recommendation stay in TS (scoreCandidate computes them from
 * the served scores). The TS scores are still computed first and are served
 * instead on any error, timeout or contract-validation failure, with a
 * `matching.service_fallback` line carrying the reason and this process's
 * fallback count. The diff is logged exactly as in shadow mode.
 *
 * The payload is a derived features dict, NOT the corpus: the AI-extracted
 * semantic scores (produced TS-side through aiJson feature candidate_score —
 * plan rule 4, no AI keys in Python), employment rows for the career maths,
 * weights, custom dimensions, the blended social score, the experience band
 * and the request timestamp. No CV text, no names, no URLs.
 *
 * The diff log carries field names and numbers only — the score sets, the
 * per-score deltas and timings. Never the payload, skill lists, evidence
 * strings, or a hash of any of them (plan rule 7: nothing candidate-derived
 * at rest, not even a fingerprint).
 *
 * The call goes through serviceFetch (@ats/security/server): safeFetch's
 * guards, with private-network addresses allowed only for the origin that
 * MATCHING_SHADOW_URL configures (deployment configuration, never user input).
 * Auth (Phase 9a mechanism): `Authorization: Bearer <token>` where the token
 * is the `matching-ml` row of `service_tokens` (serviceTokenFor) — this
 * service's own credential, never the inbound SERVICE_TOKENS list. No stored
 * token → shadow stays off; "on" falls back to TS. matching-ml checks it
 * constant-time, fail-closed.
 *
 * Request identity (9c B.6): `x-org-id` (the features' own `orgId`) and
 * `x-request-id` (../service-identity). Features without a valid orgId get no
 * call in shadow and the TS scores in "on" (`no_org`).
 */

import { log } from "@ats/observability/server";
import { serviceFetch } from "@ats/security/server";

import { MatchingShadowResponse } from "../../lib/matching-shadow.contract";
import { serviceIdentityHeaders } from "../service-identity";
import { countFallback, serviceConfig } from "../service-mode";

const TIMEOUT_MS = 20_000;

export type ShadowScoreSet = {
  overall: number;
  skills: number;
  experience: number;
  career: number;
  impactInnovation: number;
  education: number;
  social: number;
};

export type ShadowMatchDiff = {
  ts: ShadowScoreSet;
  py: ShadowScoreSet;
  deltas: Record<string, number>;
  equal: boolean;
  ms: number;
};

/** The service fetch (serviceFetch by default; injectable for tests). */
export type ServiceFetch = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
    timeoutMs: number;
  },
) => Promise<Response>;

export type ShadowDeps = {
  token?: () => Promise<string | null>;
  fetch?: ServiceFetch;
};

async function defaultToken(): Promise<string | null> {
  const { serviceTokenFor } = await import("../internal-ai.server");
  return serviceTokenFor("matching-ml");
}

/** The identity headers for the features' own org, or null without a valid one. */
function identityFor(features: unknown): Record<string, string> | null {
  return serviceIdentityHeaders((features as { orgId?: unknown } | null)?.orgId);
}

function postScore(
  url: string,
  token: string,
  identity: Record<string, string>,
  features: unknown,
  deps: ShadowDeps,
): Promise<Response> {
  const fetcher: ServiceFetch = deps.fetch ?? (serviceFetch as unknown as ServiceFetch);
  return fetcher(`${url}/score`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
      ...identity,
    },
    body: JSON.stringify(features),
    timeoutMs: TIMEOUT_MS,
  });
}

/** The service's response as a score set; -1 marks a missing score (shadow only). */
function pyScoreSet(out: {
  overall?: number;
  scores?: Record<string, number | undefined>;
}): ShadowScoreSet {
  const scores = out.scores ?? {};
  const num = (v: number | undefined, fallback = -1): number =>
    typeof v === "number" ? v : fallback;
  return {
    overall: num(out.overall),
    skills: num(scores["skills"]),
    experience: num(scores["experience"]),
    career: num(scores["career"]),
    impactInnovation: num(scores["impact_innovation"]),
    education: num(scores["education"]),
    social: num(scores["social"]),
  };
}

/** The diff log: the two score sets, per-score deltas and timing — numbers only. */
function logDiff(tsScores: ShadowScoreSet, py: ShadowScoreSet, ms: number): void {
  const deltas: Record<string, number> = {};
  let equal = true;
  for (const key of Object.keys(tsScores) as (keyof ShadowScoreSet)[]) {
    const delta = py[key] - tsScores[key];
    deltas[key] = delta;
    if (delta !== 0) equal = false;
  }
  const diff: ShadowMatchDiff = { ts: tsScores, py, deltas, equal, ms };
  if (equal) log.info("matching.shadow_match", diff);
  else log.warn("matching.shadow_diff", diff);
}

export async function shadowMatchCompare(
  features: unknown,
  tsScores: ShadowScoreSet,
  deps: ShadowDeps = {},
): Promise<void> {
  const { url } = serviceConfig("matching-ml");
  if (!url) return;
  const started = Date.now();
  try {
    const token = await (deps.token ?? defaultToken)();
    if (!token) return;
    const identity = identityFor(features);
    if (!identity) return;
    const res = await postScore(url, token, identity, features, deps);
    if (!res.ok) {
      log.warn("matching.shadow_unavailable", { status: res.status });
      return;
    }
    const out = (await res.json()) as {
      overall?: number;
      scores?: Record<string, number | undefined>;
    };
    logDiff(tsScores, pyScoreSet(out), Date.now() - started);
  } catch (e) {
    // Error name only: a message could echo a header or URL.
    log.warn("matching.shadow_unavailable", {
      error: e instanceof Error ? e.name : "unknown",
    });
  }
}

export type FallbackReason = "no_token" | "no_org" | "status" | "contract" | "timeout" | "error";

function fallback(reason: FallbackReason, extra: { status?: number; error?: string } = {}): void {
  log.warn("matching.service_fallback", {
    reason,
    ...extra,
    fallbacks: countFallback("matching-ml"),
  });
}

/**
 * A servable score: a whole number in the 0–100 range every TS score is
 * rounded and clamped to (the score columns are integers; plan 9c §5a).
 */
const servable = (n: number): boolean => Number.isInteger(n) && n >= 0 && n <= 100;

/**
 * "On" mode: the score set to serve. The service's scores when the call
 * succeeds and the response passes the contract (and every score is a whole
 * number in 0–100); otherwise the TS scores, with the fallback logged. Never throws.
 * Outside "on" it returns the TS scores without a call.
 */
export async function matchServe(
  features: unknown,
  tsScores: ShadowScoreSet,
  deps: ShadowDeps = {},
): Promise<ShadowScoreSet> {
  const { mode, url } = serviceConfig("matching-ml");
  if (mode !== "on" || !url) return tsScores;
  const started = Date.now();
  try {
    const token = await (deps.token ?? defaultToken)();
    if (!token) {
      fallback("no_token");
      return tsScores;
    }
    const identity = identityFor(features);
    if (!identity) {
      fallback("no_org");
      return tsScores;
    }
    const res = await postScore(url, token, identity, features, deps);
    if (!res.ok) {
      fallback("status", { status: res.status });
      return tsScores;
    }
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      fallback("contract");
      return tsScores;
    }
    const parsed = MatchingShadowResponse.safeParse(body);
    if (!parsed.success) {
      fallback("contract");
      return tsScores;
    }
    const py = pyScoreSet(parsed.data);
    if (!Object.values(py).every(servable)) {
      fallback("contract");
      return tsScores;
    }
    logDiff(tsScores, py, Date.now() - started);
    return py;
  } catch (e) {
    // Error name only: a message could echo a header or URL.
    const name = e instanceof Error ? e.name : "unknown";
    fallback(name === "TimeoutError" || name === "AbortError" ? "timeout" : "error", {
      error: name,
    });
    return tsScores;
  }
}
