/**
 * Phase 9c: the per-service switch for the app's Python services, read from
 * deployment configuration on every call (the Helm chart sets these env vars;
 * never request data):
 *
 *   parser       PARSER_SHADOW_URL     PARSER_SERVICE_MODE
 *   matching-ml  MATCHING_SHADOW_URL   MATCHING_SERVICE_MODE
 *   analytics-ml ANALYTICS_SHADOW_URL  ANALYTICS_SERVICE_MODE
 *
 * No URL → "off" (no call). URL set and MODE missing → "shadow", the 9b
 * behaviour. MODE "on" → the service's result is served, the TypeScript
 * result is still computed and is served on any error, timeout or contract
 * failure. An explicit "off" is honoured; any other value reads as "shadow"
 * (the TypeScript result stays the served one).
 */
export type ServiceMode = "off" | "shadow" | "on";

export type ServiceName = "parser" | "matching-ml" | "analytics-ml";

const ENV: Record<ServiceName, { url: string; mode: string }> = {
  parser: { url: "PARSER_SHADOW_URL", mode: "PARSER_SERVICE_MODE" },
  "matching-ml": { url: "MATCHING_SHADOW_URL", mode: "MATCHING_SERVICE_MODE" },
  "analytics-ml": { url: "ANALYTICS_SHADOW_URL", mode: "ANALYTICS_SERVICE_MODE" },
};

export function serviceConfig(service: ServiceName): { mode: ServiceMode; url: string | null } {
  const url = process.env[ENV[service].url] || null;
  if (!url) return { mode: "off", url: null };
  const raw = (process.env[ENV[service].mode] ?? "").trim().toLowerCase();
  if (raw === "on") return { mode: "on", url };
  if (raw === "off") return { mode: "off", url: null };
  return { mode: "shadow", url };
}

/**
 * Times the "on" path fell back to the TypeScript result, per service, since
 * this process started. Logged with every fallback line so a rise is visible
 * in the logs (plan J.4: watch the fallback count).
 */
const fallbacks: Record<ServiceName, number> = { parser: 0, "matching-ml": 0, "analytics-ml": 0 };

export function countFallback(service: ServiceName): number {
  fallbacks[service] += 1;
  return fallbacks[service];
}
