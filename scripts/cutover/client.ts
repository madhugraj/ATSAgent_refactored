/**
 * Cut-over test client (docs/refactor/cutover-test-plan.md). Talks to a locally
 * running PRODUCTION build (`.output`) over HTTP: first-party sign-in, then
 * TanStack server functions called by name.
 *
 * - Server-fn ids in a production build are sha256 hashes. The build writes
 *   .output/server/server-fn-names.json ({ hash: "module.fn" }); pass it per app.
 * - CSRF: every call sends `Sec-Fetch-Site: same-origin` and NO Origin header
 *   (port 9001 is not in the app's origin allow-list; see platform-http pipeline).
 * - Payload and response are seroval JSON (`toJSONAsync` / `fromCrossJSON`), as the
 *   framework's own fetcher does. We ask for application/json, not framed.
 * - Rate limit: 60 requests/min per IP and path, so callers pace themselves.
 *
 * Local only: refuses any base URL that is not localhost.
 */
import { readFileSync } from "node:fs";
import { defaultSerovalPlugins } from "@tanstack/router-core/ssr/client";
import { fromCrossJSON, toJSONAsync } from "seroval";

export type App = { name: string; base: string; fnByName: Map<string, string> };

export function loadApp(name: string, base: string, fnNamesFile: string): App {
  const host = new URL(base).hostname;
  if (!["127.0.0.1", "localhost", "::1"].includes(host))
    throw new Error(`${name}: refusing non-local base URL`);
  const byHash = JSON.parse(readFileSync(fnNamesFile, "utf8")) as Record<string, string>;
  const fnByName = new Map<string, string>();
  for (const [hash, qualified] of Object.entries(byHash)) {
    // Key by the bare export name: modules moved between the live repo and the
    // monorepo, so "queries.listCandidates" and "lib/queries.listCandidates" match.
    const bare = qualified.split(".").pop()!;
    if (fnByName.has(bare) && fnByName.get(bare) !== hash) fnByName.set(`${qualified}`, hash);
    else fnByName.set(bare, hash);
  }
  return { name, base: base.replace(/\/$/, ""), fnByName };
}

export class Session {
  private cookie = "";
  constructor(readonly app: App) {}

  async login(email: string, password: string): Promise<void> {
    const r = await fetch(`${this.app.base}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json", "sec-fetch-site": "same-origin" },
      body: JSON.stringify({ email, password }),
      redirect: "manual",
    });
    if (!r.ok) throw new Error(`${this.app.name}: login ${r.status}`);
    const set = r.headers.getSetCookie().find((c) => c.startsWith("atsiq_session="));
    if (!set) throw new Error(`${this.app.name}: login set no session cookie`);
    this.cookie = set.split(";")[0]!;
  }

  /** Raw HTTP to a non-server-fn route (public API, cron routes). */
  async http(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("sec-fetch-site", "same-origin");
    if (this.cookie) headers.set("cookie", this.cookie);
    return fetch(`${this.app.base}${path}`, { ...init, headers, redirect: "manual" });
  }

  /** Call a server function by export name. Tries the method given, falls back on 405. */
  async fn<T = unknown>(
    name: string,
    data?: unknown,
    method: "GET" | "POST" = "POST",
  ): Promise<{ status: number; value?: T; error?: string }> {
    const id = this.app.fnByName.get(name);
    if (!id) return { status: 0, error: `unknown server fn ${name}` };
    const payload =
      data === undefined
        ? undefined
        : JSON.stringify(await toJSONAsync({ data }, { plugins: defaultSerovalPlugins }));
    const call = async (m: "GET" | "POST") => {
      let url = `${this.app.base}/_serverFn/${id}`;
      const headers: Record<string, string> = {
        "x-tsr-serverfn": "true",
        accept: "application/json",
        "sec-fetch-site": "same-origin",
      };
      if (this.cookie) headers["cookie"] = this.cookie;
      let body: string | undefined;
      if (m === "GET" && payload) url += `?payload=${encodeURIComponent(payload)}`;
      if (m === "POST") {
        // Always a body: an empty POST with a JSON content-type fails to parse server-side.
        headers["content-type"] = "application/json";
        body = payload ?? JSON.stringify(await toJSONAsync({}, { plugins: defaultSerovalPlugins }));
      }
      return fetch(url, { method: m, headers, redirect: "manual", ...(body ? { body } : {}) });
    };
    let r = await call(method);
    if (r.status === 405) r = await call(method === "GET" ? "POST" : "GET");
    const text = await r.text();
    if (!r.ok) return { status: r.status, error: summarise(text) };
    try {
      const json = JSON.parse(text);
      const value = r.headers.get("x-tss-serialized")
        ? fromCrossJSON(json, { plugins: defaultSerovalPlugins, refs: new Map() })
        : json;
      // The framework wraps every reply as { result } or { error } (errors arrive as 200).
      if (value && typeof value === "object" && "error" in value) {
        const e = (value as { error: unknown }).error;
        return { status: r.status, error: e instanceof Error ? e.message.slice(0, 80) : "error" };
      }
      const out = value && typeof value === "object" && "result" in value ? value.result : value;
      return { status: r.status, value: out as T };
    } catch {
      return { status: r.status, error: "unparseable response" };
    }
  }
}

/** Errors are reported by shape only: never echo a body, which may hold data. */
function summarise(text: string): string {
  const m = /"(message|error)"\s*:\s*"([^"]{0,80})/.exec(text);
  return m ? m[2]! : `${text.length} bytes`;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Paces calls under the 60/min/path rate limit. */
export class Pacer {
  private last = new Map<string, number>();
  constructor(private readonly minGapMs = 1100) {}
  async wait(key: string) {
    const prev = this.last.get(key) ?? 0;
    const gap = Date.now() - prev;
    if (gap < this.minGapMs) await sleep(this.minGapMs - gap);
    this.last.set(key, Date.now());
  }
}
