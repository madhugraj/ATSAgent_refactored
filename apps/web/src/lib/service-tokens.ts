/**
 * Which internal services can hold a token, and what the platform console
 * shows for each (refactor plan Phase 9c). Client-safe: names and labels only
 * — the tokens themselves live encrypted in `service_tokens`
 * (server/internal-ai.server.ts) and are shown once, by rotateServiceTokenFn.
 */

/** Service names allowed to hold a token — rotateServiceTokenFn's allow-list. */
export const ROTATABLE_SERVICES = [
  "parser",
  "matching-ml",
  "analytics-ml",
  "voice",
  "_template",
] as const;
export type RotatableService = (typeof ROTATABLE_SERVICES)[number];

export function isRotatableService(service: string): service is RotatableService {
  return (ROTATABLE_SERVICES as readonly string[]).includes(service);
}

/** The key, in each service's Kubernetes secret, that holds its accepted tokens. */
export const SERVICE_TOKEN_SECRET_KEY = "SERVICE_TOKENS";

/**
 * The Python services the app calls (9c deploy), each with the Kubernetes
 * secret its token goes into (the Helm chart's `existingSecret` defaults).
 * None of the three calls the internal AI route, so their tokens carry an
 * empty AI-feature allow-list (empty denies every feature).
 */
export const PYTHON_SERVICES = [
  { service: "parser", label: "CV parser", secret: "ats-agent-parser-py" },
  { service: "matching-ml", label: "Matching", secret: "ats-agent-matching-ml" },
  { service: "analytics-ml", label: "Analytics", secret: "ats-agent-analytics-ml" },
] as const satisfies readonly { service: RotatableService; label: string; secret: string }[];

/** Token metadata as listServiceTokens returns it — never the token or its ciphertext. */
export type ServiceTokenMeta = {
  service: string;
  allowedFeatures: string[];
  createdAt: string;
  rotatedAt: string;
  rotatedByEmail: string | null;
};

/** One row of the service-tokens page. */
export type ServiceTokenRow = {
  service: string;
  label: string;
  /** Kubernetes secret the token goes into; null for services outside the 9c deploy. */
  secret: string | null;
  meta: ServiceTokenMeta | null;
  rotatable: boolean;
};

/** The three Python services first (always shown), then any other service that already has a token. */
export function serviceTokenRows(meta: readonly ServiceTokenMeta[]): ServiceTokenRow[] {
  const byService = new Map(meta.map((m) => [m.service, m]));
  const rows: ServiceTokenRow[] = PYTHON_SERVICES.map((s) => ({
    service: s.service,
    label: s.label,
    secret: s.secret,
    meta: byService.get(s.service) ?? null,
    rotatable: true,
  }));
  const known = new Set<string>(PYTHON_SERVICES.map((s) => s.service));
  for (const m of [...meta].sort((a, b) => a.service.localeCompare(b.service))) {
    if (known.has(m.service)) continue;
    rows.push({
      service: m.service,
      label: m.service,
      secret: null,
      meta: m,
      rotatable: isRotatableService(m.service),
    });
  }
  return rows;
}

/**
 * The rotateServiceTokenFn input for a row. The Python services get an empty
 * AI-feature allow-list; any other service keeps the list it already has, so a
 * rotation never widens or silently drops its scope.
 */
export function rotateInputFor(row: ServiceTokenRow): {
  service: RotatableService;
  allowedFeatures: string[];
} {
  if (!isRotatableService(row.service)) throw new Error(`Unknown service: ${row.service}`);
  const isPython = PYTHON_SERVICES.some((s) => s.service === row.service);
  return {
    service: row.service,
    allowedFeatures: isPython ? [] : [...(row.meta?.allowedFeatures ?? [])],
  };
}
