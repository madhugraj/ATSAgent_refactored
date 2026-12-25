import dns from "node:dns/promises";
import net from "node:net";
import { Agent, fetch as undiciFetch } from "undici";

/**
 * The only way server code may fetch an external URL. Candidate CVs, profile
 * texts and integration configs are attacker-controlled, so every server-side
 * fetch of a user-supplied URL must go through here:
 *   - http/https only
 *   - the hostname is resolved first and every resolved address is checked
 *     against private / loopback / link-local / shared ranges (SSRF + cloud
 *     metadata protection), and the connection dials the vetted address —
 *     a DNS rebind between the check and the connect cannot smuggle the
 *     socket to a private address (2026-11 audit N-2)
 *   - redirects are not followed automatically; each hop must be re-validated
 *   - a hard timeout and a response-size cap bound the fetch
 *   - methods are restricted to an allow-list (GET default; POST/PUT/PATCH/
 *     DELETE for API integrations)
 */

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_BYTES = 512_000;

function isBlockedAddress(address: string): boolean {
  if (net.isIPv4(address)) {
    const parts = address.split(".").map((n) => Number(n));
    const [a, b] = parts as [number, number, number, number];
    if (a === 0 || a === 10 || a === 127) return true; // this-network, private, loopback
    if (a === 169 && b === 254) return true; // link-local (cloud metadata)
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT (some VPC paths)
    if (a === 172 && b >= 16 && b <= 31) return true; // private
    if (a === 192 && b === 168) return true; // private
    if (a === 192 && b === 0 && parts[2] === 2) return true; // TEST-NET
    if (a >= 224) return true; // multicast + reserved
    return false;
  }
  if (net.isIPv6(address)) {
    const low = address.toLowerCase();
    if (low === "::" || low === "::1") return true; // unspecified, loopback
    if (low.startsWith("fe80")) return true; // link-local
    if (low.startsWith("fc") || low.startsWith("fd")) return true; // unique-local
    if (low.startsWith("ff")) return true; // multicast
    // IPv4-mapped (::ffff:10.0.0.1 etc.) — check the embedded v4.
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(low);
    if (mapped) return isBlockedAddress(mapped[1]!);
    return false;
  }
  return true; // not an IP we understand — block
}

/**
 * Private-network ranges (RFC 1918, shared/CGNAT, IPv6 unique-local) — the
 * only ranges an allow-listed internal service may resolve to that
 * isBlockedAddress refuses. Loopback, link-local (cloud metadata),
 * this-network, multicast, reserved and TEST-NET stay refused for every host.
 */
function isPrivateNetworkAddress(address: string): boolean {
  if (net.isIPv4(address)) {
    const [a, b] = address.split(".").map((n) => Number(n)) as [number, number];
    if (a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (net.isIPv6(address)) {
    const low = address.toLowerCase();
    if (low.startsWith("fc") || low.startsWith("fd")) return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(low);
    if (mapped) return isPrivateNetworkAddress(mapped[1]!);
    return false;
  }
  return false;
}

/** The address rule for an allow-listed internal service host (see serviceFetch). */
export function isBlockedServiceAddress(address: string): boolean {
  return isBlockedAddress(address) && !isPrivateNetworkAddress(address);
}

/**
 * Every address the host resolves to, all vetted (one private address refuses
 * the host). Returned in resolver order so the caller can fall back to the
 * next address when one is unreachable — hosts often publish a dead record.
 */
async function assertPublicHost(
  hostname: string,
  blocked: (address: string) => boolean = isBlockedAddress,
): Promise<string[]> {
  if (net.isIP(hostname)) {
    if (blocked(hostname)) throw new Error(`Blocked address: ${hostname}`);
    return [hostname];
  }
  const looked = await dns.lookup(hostname, { all: true, verbatim: true });
  if (!looked.length) throw new Error(`Could not resolve ${hostname}`);
  for (const { address } of looked) {
    if (blocked(address)) throw new Error(`Blocked address for ${hostname}`);
  }
  return [...new Set(looked.map((l) => l.address))].slice(0, MAX_ADDRESSES);
}

/** At most this many vetted addresses are tried per request. */
const MAX_ADDRESSES = 4;
/** Per-address connect timeout, so one dead address cannot eat the whole budget. */
const CONNECT_TIMEOUT_MS = 4_000;

/**
 * Failures that happen before the request is sent (no byte reached the server),
 * so trying the next vetted address can never replay a request.
 */
const CONNECT_FAILURES = new Set([
  "UND_ERR_CONNECT_TIMEOUT",
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EADDRNOTAVAIL",
  "ETIMEDOUT",
]);

export function isConnectFailure(e: unknown): boolean {
  const cause = (e as { cause?: { code?: unknown } } | null)?.cause;
  return typeof cause?.code === "string" && CONNECT_FAILURES.has(cause.code);
}

export type SafeFetchResponse = Response & { __resolvedIp?: string };

const ALLOWED_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);

/**
 * One dispatcher per vetted address: its lookup ignores the hostname and
 * returns the address that was checked, so the TLS handshake and Host header
 * still use the real hostname (certificate validation stays correct) while
 * the socket can only connect to the address assertPublicHost vetted. Agents
 * are cached per address — the pin is the address itself, so reuse is safe,
 * and a later rebind simply vetts into a different (or refused) address.
 */
const pinnedAgents = new Map<string, Agent>();
const MAX_PINNED_AGENTS = 32;

function pinnedAgentFor(ip: string): Agent {
  let agent = pinnedAgents.get(ip);
  if (!agent) {
    agent = new Agent({
      connect: {
        timeout: CONNECT_TIMEOUT_MS,
        lookup: (_hostname, _options, callback) => {
          callback(null, [{ address: ip, family: net.isIP(ip) as 4 | 6 }]);
        },
      },
    });
    if (pinnedAgents.size >= MAX_PINNED_AGENTS) {
      const oldest = pinnedAgents.keys().next().value;
      if (oldest !== undefined) {
        const evicted = pinnedAgents.get(oldest);
        pinnedAgents.delete(oldest);
        void evicted?.close().catch(() => {});
      }
    }
    pinnedAgents.set(ip, agent);
  }
  return agent;
}

type FetchOpts = {
  timeoutMs?: number;
  method?: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
};

/** serviceFetch's default response cap: a parsed 15 MB document's text, with room to spare. */
const SERVICE_MAX_BYTES = 32_000_000;

/** Statuses whose Response must have a null body. */
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

/**
 * Read a response body with a hard size cap, then hand back an equivalent
 * Response whose body is already in memory. Called before the request's abort
 * timer is cleared, so the timeout covers the whole body, not just the headers.
 */
export async function bufferedWithCap(res: Response, maxBytes: number): Promise<Response> {
  // A declared length over the cap is refused before any of the body is read.
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    void res.body?.cancel().catch(() => {});
    throw new Error(`Response exceeded ${maxBytes} bytes.`);
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = res.body?.getReader();
  if (reader) {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        void reader.cancel().catch(() => {});
        throw new Error(`Response exceeded ${maxBytes} bytes.`);
      }
      chunks.push(value);
    }
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return new Response(NULL_BODY_STATUSES.has(res.status) ? null : merged, {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
  });
}

/** The URL checks every fetch here shares: http/https, no credentials, allowed method. */
function checkedUrl(rawUrl: string, method: string): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("Malformed URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("Only http/https URLs can be fetched.");
  }
  if (url.username || url.password) throw new Error("Credentials in URLs are not allowed.");
  if (!ALLOWED_METHODS.has(method)) throw new Error(`Method not allowed: ${method}`);
  return url;
}

/** Dial the vetted addresses in turn (see safeFetch), never following a redirect. */
async function fetchVetted(
  url: URL,
  addresses: string[],
  method: string,
  opts: FetchOpts | undefined,
  /** When set, the body is read (within the timeout, up to this many bytes) before returning. */
  bufferMaxBytes?: number,
): Promise<SafeFetchResponse> {
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    // Dial the resolved, vetted IP for this request through a dispatcher whose
    // lookup only ever returns that address: a rebind between the check and
    // the connection cannot smuggle us to a private address. The URL keeps its
    // hostname, so the Host header and TLS certificate validation are correct.
    // The dispatcher is honoured on Node (the production runtime); Bun's fetch
    // ignores it, so under `bun test`/Bun dev the pre-connect vetting below is
    // the only guard — production dials the vetted address regardless of DNS.
    // Each vetted address in turn: the next is tried only when the connection
    // itself failed (nothing was sent), within the one overall timeout.
    let lastError: unknown;
    let response: SafeFetchResponse | undefined;
    for (const resolvedIp of addresses) {
      try {
        const res = (await undiciFetch(url, {
          method,
          headers: opts?.headers ?? {},
          ...(opts?.body !== undefined ? { body: opts.body } : {}),
          redirect: "manual",
          signal: controller.signal,
          dispatcher: pinnedAgentFor(resolvedIp),
        } as Parameters<typeof undiciFetch>[1])) as unknown as SafeFetchResponse;
        res.__resolvedIp = resolvedIp;
        response = res;
        break;
      } catch (e) {
        lastError = e;
        if (controller.signal.aborted || !isConnectFailure(e)) throw e;
      }
    }
    if (!response) throw lastError;
    // Reading the body is outside the retry loop (a body error is never a
    // connect failure to retry) but inside the timer, so the timeout covers it.
    if (bufferMaxBytes === undefined) return response;
    const out = (await bufferedWithCap(response, bufferMaxBytes)) as SafeFetchResponse;
    if (response.__resolvedIp !== undefined) out.__resolvedIp = response.__resolvedIp;
    return out;
  } finally {
    clearTimeout(timer);
  }
}

export async function safeFetch(
  rawUrl: string,
  opts?: {
    timeoutMs?: number;
    maxBytes?: number;
    /** Defaults to GET. Redirects are never followed, so POSTs are never replayed. */
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  },
): Promise<SafeFetchResponse> {
  const method = (opts?.method ?? "GET").toUpperCase();
  const url = checkedUrl(rawUrl, method);
  const addresses = await assertPublicHost(url.hostname);
  return fetchVetted(url, addresses, method, opts);
}

/**
 * The deployment-config env vars that name the app's internal Python
 * services (Phase 9). The allow-list of serviceFetch is built from these
 * alone, at call time — never from request data, never from a caller's
 * argument — so no user-supplied URL can reach the private network.
 */
export const SERVICE_URL_ENV_VARS = [
  "PARSER_SHADOW_URL",
  "MATCHING_SHADOW_URL",
  "ANALYTICS_SHADOW_URL",
  "AI_CORE_URL",
  "AGENTS_SERVICE_URL",
] as const;

/** The origins (scheme, host, port) the service env vars configure; malformed values are skipped. */
export function configuredServiceOrigins(env: NodeJS.ProcessEnv = process.env): Set<string> {
  const origins = new Set<string>();
  for (const name of SERVICE_URL_ENV_VARS) {
    const raw = env[name];
    if (!raw) continue;
    try {
      origins.add(new URL(raw).origin);
    } catch {
      // A malformed deployment value allows nothing.
    }
  }
  return origins;
}

/**
 * safeFetch for the app's own internal services on the private cluster
 * network (Phase 9 plan rule 2). Every safeFetch guard holds — http/https
 * only, no credentials in the URL, the method allow-list, every resolved
 * address vetted and the connection pinned to a vetted address, redirects
 * never followed, the timeout — with one difference: the URL's origin must be
 * exactly one configured by SERVICE_URL_ENV_VARS, and for that origin
 * private-network addresses (RFC 1918, shared/CGNAT, IPv6 unique-local) are
 * allowed. Any other origin is refused before DNS. Loopback, link-local
 * (cloud metadata), this-network, multicast and reserved addresses stay
 * refused even for an allow-listed name, so a DNS answer for a service name
 * that points there is refused like any other blocked address; a public
 * answer is allowed (the name is still deployment config). The body may be
 * bytes (the parser's document wire). Unlike safeFetch, the response body is
 * read before this returns: the timeout covers it and it is capped at
 * `maxBytes` (32 MB by default).
 */
export async function serviceFetch(
  rawUrl: string,
  opts?: FetchOpts & { maxBytes?: number },
): Promise<SafeFetchResponse> {
  const method = (opts?.method ?? "GET").toUpperCase();
  const url = checkedUrl(rawUrl, method);
  if (!configuredServiceOrigins().has(url.origin)) {
    throw new Error("Not a configured service origin.");
  }
  const addresses = await assertPublicHost(url.hostname, isBlockedServiceAddress);
  // The body is read inside the timeout and capped (SERVICE_MAX_BYTES unless
  // maxBytes is given): a stalled or oversized answer fails the call, so the
  // callers' fallback runs instead of waiting on the body.
  return fetchVetted(url, addresses, method, opts, opts?.maxBytes ?? SERVICE_MAX_BYTES);
}

/**
 * Follow up to `hops` redirects, re-validating every location; then read the
 * body with a hard size cap. Returns text plus the final content-type.
 */
export async function safeFetchText(
  rawUrl: string,
  opts?: {
    timeoutMs?: number;
    maxBytes?: number;
    hops?: number;
    /** Forwarded to safeFetch (e.g. an Authorization header for hosted documents). */
    headers?: Record<string, string>;
  },
): Promise<{ text: string; contentType: string; finalUrl: string }> {
  const maxBytes = opts?.maxBytes ?? DEFAULT_MAX_BYTES;
  let current = rawUrl;
  for (let hop = 0; hop <= (opts?.hops ?? 2); hop++) {
    const res = await safeFetch(current, opts);
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) throw new Error("Redirect without a location.");
      current = new URL(location, current).toString();
      continue;
    }
    if (!res.ok) throw new Error(`Upstream returned ${res.status}`);
    const reader = res.body?.getReader();
    if (!reader)
      return { text: "", contentType: res.headers.get("content-type") ?? "", finalUrl: current };
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        void reader.cancel();
        throw new Error(`Response exceeded ${maxBytes} bytes.`);
      }
      chunks.push(value);
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      merged.set(c, offset);
      offset += c.byteLength;
    }
    return {
      text: new TextDecoder("utf-8", { fatal: false }).decode(merged),
      contentType: res.headers.get("content-type") ?? "",
      finalUrl: current,
    };
  }
  throw new Error("Too many redirects.");
}
