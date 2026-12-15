/**
 * The analytics-ml service caller (Phase 9b shadow, Phase 9c "on") for its
 * three computations: selection parity (four-fifths rule by intake source),
 * pool coverage and demand outlook. Each runs after the TS result exists,
 * built the same way as the parser and matching callers:
 *
 * - off (no ANALYTICS_SHADOW_URL): no call; the TS result is returned as is.
 * - shadow (URL, no ANALYTICS_SERVICE_MODE): the TS result is returned at
 *   once and the service call runs in the background; its diff is logged.
 *   Never blocks, never throws into the caller.
 * - on (ANALYTICS_SERVICE_MODE=on): the service's result is served after it
 *   passes the zod contract; on any error, timeout or contract failure the
 *   TS result is served and `analytics.service_fallback` is logged with the
 *   reason and this process's fallback count. The diff is logged as in shadow.
 *
 * The call goes through serviceFetch (@ats/security/server): safeFetch's
 * guards, with private-network addresses allowed only for the origin that
 * ANALYTICS_SHADOW_URL configures. Auth: `Authorization: Bearer <token>`, the
 * `analytics-ml` row of `service_tokens` (serviceTokenFor) — this service's
 * own credential. No stored token → shadow stays off; "on" falls back.
 * Request identity (9c B.6): `x-org-id` (the request's own `orgId`) and
 * `x-request-id` (../service-identity); an invalid org id is a `no_org` outcome.
 *
 * Logs carry the computation name, counts, numeric deltas, booleans, a
 * reason code and timings only: never a source label, requisition or role
 * name, skill, market reason, evidence line, or a hash of any of them.
 */
import { log } from "@ats/observability/server";
import { serviceFetch } from "@ats/security/server";
import type { z } from "zod";

import {
  AnalyticsDemandOutlookResponse,
  AnalyticsPoolCoverageResponse,
  AnalyticsSelectionParityResponse,
  type AnalyticsDemandOutlookRequest,
  type AnalyticsPoolCoverageRequest,
  type AnalyticsSelectionParityRequest,
} from "../../lib/analytics-shadow.contract";
import type { CoverageRow } from "../../lib/pool-coverage";
import type { OutlookRow } from "../../lib/demand-outlook";
import { serviceIdentityHeaders } from "../service-identity";
import { countFallback, serviceConfig } from "../service-mode";

const TIMEOUT_MS = 20_000;

export type Computation = "selection_parity" | "pool_coverage" | "demand_outlook";

/** The service fetch (serviceFetch by default; injectable for tests). */
export type ServiceFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; timeoutMs: number },
) => Promise<Response>;

export type AnalyticsDeps = {
  token?: () => Promise<string | null>;
  fetch?: ServiceFetch;
};

/** A numbers-only diff: counts, deltas and booleans. */
export type AnalyticsDiff = Record<string, number | boolean>;

async function defaultToken(): Promise<string | null> {
  const { serviceTokenFor } = await import("../internal-ai.server");
  return serviceTokenFor("analytics-ml");
}

type Spec<Res, Out> = {
  computation: Computation;
  path: string;
  response: z.ZodType<Res>;
  /** The servable result from a contract-valid response. */
  toServed: (py: Res) => Out;
  diff: (ts: Out, py: Res) => AnalyticsDiff;
};

type Outcome<Res> =
  | { ok: true; py: Res; ms: number }
  | {
      ok: false;
      reason: "no_token" | "no_org" | "status" | "contract" | "timeout" | "error";
      status?: number;
      error?: string;
    };

/** Every analytics request names its org; it also goes in the x-org-id header. */
type OrgRequest = { orgId: string };

async function call<Res>(
  url: string,
  path: string,
  response: z.ZodType<Res>,
  request: OrgRequest,
  deps: AnalyticsDeps,
): Promise<Outcome<Res>> {
  const started = Date.now();
  try {
    const token = await (deps.token ?? defaultToken)();
    if (!token) return { ok: false, reason: "no_token" };
    const identity = serviceIdentityHeaders(request.orgId);
    if (!identity) return { ok: false, reason: "no_org" };
    const fetcher: ServiceFetch = deps.fetch ?? (serviceFetch as unknown as ServiceFetch);
    const res = await fetcher(`${url}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
        ...identity,
      },
      body: JSON.stringify(request),
      timeoutMs: TIMEOUT_MS,
    });
    if (!res.ok) return { ok: false, reason: "status", status: res.status };
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      return { ok: false, reason: "contract" };
    }
    const parsed = response.safeParse(body);
    if (!parsed.success) return { ok: false, reason: "contract" };
    return { ok: true, py: parsed.data, ms: Date.now() - started };
  } catch (e) {
    // Error name only: a message could echo a header or URL.
    const name = e instanceof Error ? e.name : "unknown";
    return {
      ok: false,
      reason: name === "TimeoutError" || name === "AbortError" ? "timeout" : "error",
      error: name,
    };
  }
}

function logDiff(computation: Computation, diff: AnalyticsDiff, ms: number): void {
  const line = { computation, ...diff, ms };
  if (diff["equal"]) log.info("analytics.shadow_match", line);
  else log.warn("analytics.shadow_diff", line);
}

async function run<Res, Out, Req extends OrgRequest>(
  spec: Spec<Res, Out>,
  request: Req,
  ts: Out,
  deps: AnalyticsDeps,
): Promise<Out> {
  const { mode, url } = serviceConfig("analytics-ml");
  if (mode === "off" || !url) return ts;
  if (mode === "shadow") {
    void call(url, spec.path, spec.response, request, deps)
      .then((out) => {
        if (out.ok) logDiff(spec.computation, spec.diff(ts, out.py), out.ms);
        else if (out.reason !== "no_token")
          log.warn("analytics.shadow_unavailable", {
            computation: spec.computation,
            reason: out.reason,
            ...(out.status !== undefined ? { status: out.status } : {}),
            ...(out.error !== undefined ? { error: out.error } : {}),
          });
      })
      .catch(() => {});
    return ts;
  }
  const out = await call(url, spec.path, spec.response, request, deps);
  if (!out.ok) {
    log.warn("analytics.service_fallback", {
      computation: spec.computation,
      reason: out.reason,
      ...(out.status !== undefined ? { status: out.status } : {}),
      ...(out.error !== undefined ? { error: out.error } : {}),
      fallbacks: countFallback("analytics-ml"),
    });
    return ts;
  }
  try {
    logDiff(spec.computation, spec.diff(ts, out.py), out.ms);
    return spec.toServed(out.py);
  } catch {
    return ts;
  }
}

/* ---------------------------------------------------------------- diffs */

const EPS = 1e-9;

/** Rows matched by key: counts of one-sided keys, order mismatches and per-field deltas. */
function matchRows<T, U>(
  ts: T[],
  py: U[],
  tsKey: (r: T) => string,
  pyKey: (r: U) => string,
): { pairs: [T, U][]; unmatched: number; orderMismatches: number } {
  const byKey = new Map(py.map((r) => [pyKey(r), r]));
  const pairs: [T, U][] = [];
  for (const r of ts) {
    const other = byKey.get(tsKey(r));
    if (other) pairs.push([r, other]);
  }
  let orderMismatches = 0;
  for (let i = 0; i < Math.max(ts.length, py.length); i++) {
    const a = ts[i];
    const b = py[i];
    if (!a || !b || tsKey(a) !== pyKey(b)) orderMismatches++;
  }
  return { pairs, unmatched: ts.length + py.length - 2 * pairs.length, orderMismatches };
}

const maxDelta = (values: number[]): number => values.reduce((m, v) => Math.max(m, Math.abs(v)), 0);

const sameList = (a: string[], b: string[]): boolean =>
  a.length === b.length && a.every((v, i) => v === b[i]);

type ParityResult = { rows: ParityRow[]; breaches: ParityRow[] };
type ParityRow = { source: string; advanced: number; total: number; rate: number; parity: number };

export function selectionParityDiff(
  ts: ParityResult,
  py: z.infer<typeof AnalyticsSelectionParityResponse>,
): AnalyticsDiff {
  const m = matchRows(
    ts.rows,
    py.rows,
    (r) => r.source,
    (r) => r.source,
  );
  const countMismatches = m.pairs.filter(
    ([a, b]) => a.advanced !== b.advanced || a.total !== b.total,
  ).length;
  const maxRateDelta = maxDelta(m.pairs.map(([a, b]) => b.rate - a.rate));
  const maxParityDelta = maxDelta(m.pairs.map(([a, b]) => b.parity - a.parity));
  const equal =
    m.unmatched === 0 &&
    m.orderMismatches === 0 &&
    countMismatches === 0 &&
    maxRateDelta <= EPS &&
    maxParityDelta <= EPS &&
    ts.breaches.length === py.breaches.length;
  return {
    tsRows: ts.rows.length,
    pyRows: py.rows.length,
    tsBreaches: ts.breaches.length,
    pyBreaches: py.breaches.length,
    unmatched: m.unmatched,
    orderMismatches: m.orderMismatches,
    countMismatches,
    maxRateDelta,
    maxParityDelta,
    equal,
  };
}

export function poolCoverageDiff(
  ts: CoverageRow[],
  py: z.infer<typeof AnalyticsPoolCoverageResponse>,
): AnalyticsDiff {
  const m = matchRows(
    ts,
    py.rows,
    (r) => `${r.kind}:${r.key}`,
    (r) => `${r.kind}:${r.key}`,
  );
  const fieldMismatches = m.pairs.filter(
    ([a, b]) =>
      a.demand !== b.demand ||
      a.strong !== b.strong ||
      a.partial !== b.partial ||
      a.internal !== b.internal ||
      a.status !== b.status ||
      a.label !== b.label ||
      !sameList(a.missingSkills, b.missingSkills),
  ).length;
  const maxRatioDelta = maxDelta(m.pairs.map(([a, b]) => b.ratio - a.ratio));
  const maxFreshShareDelta = maxDelta(m.pairs.map(([a, b]) => b.freshShare - a.freshShare));
  const equal =
    m.unmatched === 0 &&
    m.orderMismatches === 0 &&
    fieldMismatches === 0 &&
    maxRatioDelta <= EPS &&
    maxFreshShareDelta <= EPS;
  return {
    tsRows: ts.length,
    pyRows: py.rows.length,
    unmatched: m.unmatched,
    orderMismatches: m.orderMismatches,
    fieldMismatches,
    maxRatioDelta,
    maxFreshShareDelta,
    pyGreen: py.summary.green,
    pyAmber: py.summary.amber,
    pyRed: py.summary.red,
    equal,
  };
}

export type OutlookResult = { rows: OutlookRow[]; historyQuarters: number; thinHistory: boolean };

export function demandOutlookDiff(
  ts: OutlookResult,
  py: z.infer<typeof AnalyticsDemandOutlookResponse>,
): AnalyticsDiff {
  const m = matchRows(
    ts.rows,
    py.rows,
    (r) => r.role,
    (r) => r.role,
  );
  const confidenceMismatches = m.pairs.filter(([a, b]) => a.confidence !== b.confidence).length;
  const signalMismatches = m.pairs.filter(
    ([a, b]) =>
      a.emerging !== b.emerging ||
      a.coverage !== b.coverage ||
      (a.market?.outlook ?? null) !== (b.market?.outlook ?? null) ||
      !sameList(a.internal?.quarters.map(String) ?? [], b.internal?.quarters.map(String) ?? []),
  ).length;
  const evidenceMismatches = m.pairs.filter(([a, b]) => !sameList(a.evidence, b.evidence)).length;
  const maxScoreDelta = maxDelta(m.pairs.map(([a, b]) => b.score - a.score));
  const equal =
    m.unmatched === 0 &&
    m.orderMismatches === 0 &&
    confidenceMismatches === 0 &&
    signalMismatches === 0 &&
    evidenceMismatches === 0 &&
    maxScoreDelta <= EPS &&
    ts.historyQuarters === py.historyQuarters &&
    ts.thinHistory === py.thinHistory;
  return {
    tsRows: ts.rows.length,
    pyRows: py.rows.length,
    tsHistoryQuarters: ts.historyQuarters,
    pyHistoryQuarters: py.historyQuarters,
    unmatched: m.unmatched,
    orderMismatches: m.orderMismatches,
    confidenceMismatches,
    signalMismatches,
    evidenceMismatches,
    maxScoreDelta,
    equal,
  };
}

/* ---------------------------------------------------------- the callers */

/** Selection parity: `pairs` are the `{source, stage}` rows the TS query read. */
export function selectionParityService(
  orgId: string,
  pairs: AnalyticsSelectionParityRequest["pairs"],
  ts: ParityResult,
  deps: AnalyticsDeps = {},
): Promise<ParityResult> {
  return run(
    {
      computation: "selection_parity",
      path: "/selection-parity",
      response: AnalyticsSelectionParityResponse,
      toServed: (py) => ({ rows: py.rows, breaches: py.breaches }),
      diff: selectionParityDiff,
    },
    { orgId, pairs } satisfies AnalyticsSelectionParityRequest,
    ts,
    deps,
  );
}

/** Pool coverage rows for one demand set (the summary stays TS, over the served rows). */
export function poolCoverageService(
  orgId: string,
  demands: AnalyticsPoolCoverageRequest["demands"],
  pool: { skills: string[]; isInternal: boolean; seenAt: Date }[],
  now: Date,
  ts: CoverageRow[],
  deps: AnalyticsDeps = {},
): Promise<CoverageRow[]> {
  return run(
    {
      computation: "pool_coverage",
      path: "/pool-coverage",
      response: AnalyticsPoolCoverageResponse,
      toServed: (py) => py.rows,
      diff: poolCoverageDiff,
    },
    {
      orgId,
      now: now.toISOString(),
      demands: demands.map(({ key, kind, label, skills, demand }) => ({
        key,
        kind,
        label,
        skills,
        demand,
      })),
      // Only what the computation reads: no ids, names or CV text.
      pool: pool.map((p) => ({
        skills: p.skills,
        isInternal: p.isInternal,
        seenAt: p.seenAt.toISOString(),
      })),
    } satisfies AnalyticsPoolCoverageRequest,
    ts,
    deps,
  );
}

/** Demand outlook: the ranked rows and the history horizon (the rest stays TS). */
export function demandOutlookService(
  input: Omit<AnalyticsDemandOutlookRequest, "now" | "requisitions"> & {
    now: Date;
    requisitions: { role: string; createdAt: Date; openings: number }[];
  },
  ts: OutlookResult,
  deps: AnalyticsDeps = {},
): Promise<OutlookResult> {
  return run(
    {
      computation: "demand_outlook",
      path: "/demand-outlook",
      response: AnalyticsDemandOutlookResponse,
      toServed: (py) => ({
        rows: py.rows,
        historyQuarters: py.historyQuarters,
        thinHistory: py.thinHistory,
      }),
      diff: demandOutlookDiff,
    },
    {
      ...input,
      now: input.now.toISOString(),
      requisitions: input.requisitions.map((r) => ({
        role: r.role,
        createdAt: r.createdAt.toISOString(),
        openings: r.openings,
      })),
    } satisfies AnalyticsDemandOutlookRequest,
    ts,
    deps,
  );
}
