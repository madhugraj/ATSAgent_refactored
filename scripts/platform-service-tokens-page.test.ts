/**
 * Platform console → Service tokens (apps/web/src/routes/platform_.service-tokens.tsx,
 * Phase 9c): the page lists the three Python services, asks before issuing or
 * rotating, calls rotateServiceTokenFn with the right service and an empty
 * AI-feature list, shows the token once, and drops it on close.
 *
 * No DOM here: the flow is a reducer plus one async step
 * (components/service-token-flow.ts), so it is driven directly; the reveal and
 * the table are rendered with renderToStaticMarkup; and the page's files are
 * read to prove the token never reaches storage, the URL, the query cache or
 * the console. The server-side gate is in scripts/platform-service-tokens.test.ts.
 *
 * Run: bun test scripts/platform-service-tokens-page.test.ts
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
  IDLE,
  issueServiceToken,
  tokenFlowReducer,
  type RotateServiceToken,
  type TokenFlow,
  type TokenFlowAction,
} from "../apps/web/src/components/service-token-flow";
import {
  ServiceTokenTable,
  ServiceTokensPanel,
  TokenRevealBody,
} from "../apps/web/src/components/ServiceTokens";
import {
  PYTHON_SERVICES,
  ROTATABLE_SERVICES,
  rotateInputFor,
  serviceTokenRows,
  type ServiceTokenMeta,
} from "../apps/web/src/lib/service-tokens";
import { NAV_GROUPS } from "../apps/web/src/components/nav-config";

const FAKE_TOKEN = "test-token-not-real";
const WEB = join(import.meta.dir, "..", "apps", "web", "src");

const meta = (service: string, extra: Partial<ServiceTokenMeta> = {}): ServiceTokenMeta => ({
  service,
  allowedFeatures: [],
  createdAt: "2026-12-01T10:00:00.000Z",
  rotatedAt: "2026-12-02T10:00:00.000Z",
  rotatedByEmail: null,
  ...extra,
});

/** Run the flow the way the panel does: a reducer, fed by the confirm step. */
function harness(rotate: RotateServiceToken) {
  let state: TokenFlow = IDLE;
  const seen: TokenFlow[] = [];
  const dispatch = (a: TokenFlowAction) => {
    state = tokenFlowReducer(state, a);
    seen.push(state);
  };
  return {
    dispatch,
    seen,
    get state() {
      return state;
    },
  };
}

describe("rows", () => {
  test("the three Python services always show, with their secret, even with no token yet", () => {
    const rows = serviceTokenRows([]);
    expect(rows.map((r) => r.service)).toEqual(["parser", "matching-ml", "analytics-ml"]);
    expect(rows.map((r) => r.secret)).toEqual([
      "ats-agent-parser-py",
      "ats-agent-matching-ml",
      "ats-agent-analytics-ml",
    ]);
    expect(rows.every((r) => r.meta === null && r.rotatable)).toBe(true);
  });

  test("another service that already has a token is listed after them", () => {
    const rows = serviceTokenRows([
      meta("voice", { allowedFeatures: ["voice.summary"] }),
      meta("parser"),
    ]);
    expect(rows.map((r) => r.service)).toEqual(["parser", "matching-ml", "analytics-ml", "voice"]);
    expect(rows[0]!.meta?.rotatedAt).toBe("2026-12-02T10:00:00.000Z");
    expect(rows[3]).toMatchObject({ secret: null, rotatable: true });
  });

  test("a stored service outside the rotation allow-list is shown but cannot be rotated", () => {
    const rows = serviceTokenRows([meta("legacy-svc")]);
    expect(rows.at(-1)).toMatchObject({ service: "legacy-svc", rotatable: false });
    expect(() => rotateInputFor(rows.at(-1)!)).toThrow();
  });

  test("every Python service is in the rotation function's allow-list", () => {
    for (const s of PYTHON_SERVICES) expect(ROTATABLE_SERVICES).toContain(s.service);
  });

  test("the Python services rotate with an empty AI-feature list; others keep theirs", () => {
    const [parser] = serviceTokenRows([meta("parser", { allowedFeatures: ["x"] })]);
    expect(rotateInputFor(parser!)).toEqual({ service: "parser", allowedFeatures: [] });
    const voice = serviceTokenRows([meta("voice", { allowedFeatures: ["voice.summary"] })]).at(-1)!;
    expect(rotateInputFor(voice)).toEqual({ service: "voice", allowedFeatures: ["voice.summary"] });
  });
});

describe("issue / rotate flow", () => {
  test("confirm → rotate(service, []) → token shown → close drops it", async () => {
    const calls: unknown[] = [];
    const rotate: RotateServiceToken = async (opts) => {
      calls.push(opts);
      return { ok: true, token: FAKE_TOKEN };
    };
    const h = harness(rotate);
    const row = serviceTokenRows([meta("matching-ml")])[1]!;

    h.dispatch({ type: "ask", row });
    expect(h.state.step).toBe("confirm");
    expect(calls).toEqual([]); // nothing happens before the operator confirms

    await issueServiceToken(row, rotate, h.dispatch);
    expect(calls).toEqual([{ data: { service: "matching-ml", allowedFeatures: [] } }]);
    expect(h.state).toMatchObject({ step: "reveal", token: FAKE_TOKEN });
    expect(h.seen.map((s) => s.step)).toEqual(["confirm", "issuing", "reveal"]);

    h.dispatch({ type: "close" });
    expect(h.state).toEqual(IDLE);
    expect(JSON.stringify(h.state)).not.toContain(FAKE_TOKEN);
  });

  test("cancelling the confirmation never calls rotate", () => {
    const h = harness(async () => {
      throw new Error("must not be called");
    });
    h.dispatch({ type: "ask", row: serviceTokenRows([])[0]! });
    h.dispatch({ type: "close" });
    expect(h.state).toEqual(IDLE);
  });

  test("a failure keeps the dialog open with the reason, and no token", async () => {
    const rotate: RotateServiceToken = async () => {
      throw new Error("Super-user access only.");
    };
    const h = harness(rotate);
    const row = serviceTokenRows([])[0]!;
    h.dispatch({ type: "ask", row });
    await issueServiceToken(row, rotate, h.dispatch);
    expect(h.state).toEqual({
      step: "failed",
      row,
      message: "The token was not issued. Super-user access only.",
    });
  });

  test("an empty answer is a failure, not an empty token on screen", async () => {
    const rotate: RotateServiceToken = async () => ({ ok: true, token: "" });
    const h = harness(rotate);
    const row = serviceTokenRows([])[2]!;
    h.dispatch({ type: "ask", row });
    await issueServiceToken(row, rotate, h.dispatch);
    expect(h.state.step).toBe("failed");
  });

  test("a token on screen is never replaced by another ask, and a running issue cannot be closed", () => {
    const [a, b] = serviceTokenRows([]);
    let s = tokenFlowReducer(IDLE, { type: "ask", row: a! });
    s = tokenFlowReducer(s, { type: "start" });
    expect(tokenFlowReducer(s, { type: "close" }).step).toBe("issuing");
    s = tokenFlowReducer(s, { type: "issued", token: FAKE_TOKEN });
    expect(tokenFlowReducer(s, { type: "ask", row: b! })).toBe(s);
  });
});

describe("rendering", () => {
  test("the reveal is a read-only field with the next steps", () => {
    const row = serviceTokenRows([])[0]!;
    const html = renderToStaticMarkup(createElement(TokenRevealBody, { row, token: FAKE_TOKEN }));
    expect(html).toMatch(
      /<input[^>]*readOnly=""[^>]*value="test-token-not-real"|<input[^>]*value="test-token-not-real"[^>]*readOnly=""/i,
    );
    expect(html).toContain('autoComplete="off"');
    expect(html).toContain("SERVICE_TOKENS");
    expect(html).toContain("ats-agent-parser-py");
    expect(html).toContain("only time it is shown");
  });

  test("the table offers Issue for a missing token, Rotate for an existing one", () => {
    const rows = serviceTokenRows([meta("parser", { rotatedByEmail: "admin@example.test" })]);
    const html = renderToStaticMarkup(
      createElement(ServiceTokenTable, { rows, onRotate: () => {} }),
    );
    const parserRow = html.slice(
      html.indexOf('data-service="parser"'),
      html.indexOf('data-service="matching-ml"'),
    );
    expect(parserRow).toContain("Rotate");
    expect(parserRow).toContain("admin@example.test");
    expect(html.slice(html.indexOf('data-service="matching-ml"'))).toContain("Issue");
  });

  test("the panel shows no token and no dialog until something is confirmed", () => {
    const html = renderToStaticMarkup(
      createElement(ServiceTokensPanel, {
        rows: serviceTokenRows([]),
        rotate: async () => ({ ok: true, token: FAKE_TOKEN }),
      }),
    );
    expect(html).not.toContain(FAKE_TOKEN);
    expect(html).not.toContain('role="alertdialog"');
  });
});

describe("the token is never kept", () => {
  const files = [
    "routes/platform_.service-tokens.tsx",
    "components/ServiceTokens.tsx",
    "components/service-token-flow.ts",
    "lib/service-tokens.ts",
  ].map((f) => ({ f, src: readFileSync(join(WEB, f), "utf8") }));

  test("no storage, URL, query-cache, mutation-cache or console use on the page", () => {
    const banned = [
      /localStorage|sessionStorage|indexedDB|document\.cookie/,
      /useMutation|setQueryData|setQueriesData/,
      /useNavigate|navigate\(|useSearch|history\.(push|replace)State/,
      /console\.(log|info|warn|error|debug)/,
      /sendBeacon|\banalytics\.|\btrack\(|posthog|gtag/,
    ];
    for (const { f, src } of files)
      for (const re of banned)
        expect({ f, re: String(re), hit: re.test(src) }).toEqual({ f, re: String(re), hit: false });
  });

  test("the query cache holds only listServiceTokens' metadata; rotate is called directly", () => {
    const route = files[0]!.src;
    expect(route).toContain("useServerFn(rotateServiceTokenFn)");
    expect(route.match(/useQuery\(/g)?.length).toBe(1);
    expect(route).toMatch(/queryFn: \(\) => fetchTokens\(\)/);
    const panel = files[1]!.src;
    expect(panel).toContain("issueServiceToken(flow.row, rotate, dispatch)");
    // Toasts never carry the token.
    for (const m of panel.matchAll(/toast\.\w+\(([^)]*)\)/g)) expect(m[1]).not.toContain("token");
  });
});

describe("navigation", () => {
  test("the menu link is for super users only", () => {
    const item = NAV_GROUPS.flatMap((g) => g.items).find(
      (i) => i.to === "/platform/service-tokens",
    );
    expect(item).toBeDefined();
    const ctx = (isSuperUser: boolean) => ({ isSuperUser, claimable: true }) as never;
    expect(item!.show(ctx(true))).toBe(true);
    expect(item!.show(ctx(false))).toBe(false);
  });
});
