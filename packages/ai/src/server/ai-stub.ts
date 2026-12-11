/**
 * AI gateway stub for the LOCAL cut-over test rig only (docs/refactor/cutover-test-plan.md §C).
 *
 * With the stub on, aiJson / aiResearchJson / aiAgentStep answer from a fixture
 * built from the caller's own zod schema and validated by it, before any
 * provider, organisation key (BYO) or fallback path is touched. Each call
 * writes one ai_usage_events row (provider and model "stub", zero tokens) and
 * NO training_inferences row. A stubbed score proves the flows run, never that
 * scores match.
 *
 * It is on only with AI_STUB=1 AND AI_STUB_ACK=local-cutover-test, and the
 * module refuses to load (throws) when the environment could be a real one:
 *   - any real provider credential is set (STUB_FORBIDDEN_KEYS);
 *   - KUBERNETES_SERVICE_HOST is set (any pod, any cluster);
 *   - DATABASE_URL points at anything but a Unix socket or the loopback host.
 * The Helm chart refuses to render AI_STUB*, and scripts/deploy-helm.sh refuses it.
 */
import { z } from "zod";

export const STUB_ACK = "local-cutover-test";
export const STUB_ENGINE = "stub";

/** Server-level credentials that could make a real call (org BYO keys live in the DB). */
export const STUB_FORBIDDEN_KEYS = [
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GOOGLE_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_GENERATIVE_AI_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "VERTEX_PROJECT",
] as const;

const LOOPBACK = new Set(["", "localhost", "127.0.0.1", "::1", "[::1]"]);

type Env = Record<string, string | undefined>;

/**
 * Whether the stub is on for this environment. Throws (refuses to load) when
 * AI_STUB is requested in an environment that could be real.
 */
export function resolveAiStub(env: Env = process.env): boolean {
  const wanted = env["AI_STUB"] !== undefined && env["AI_STUB"] !== "" && env["AI_STUB"] !== "0";
  if (!wanted) return false;
  if (env["AI_STUB"] !== "1" || env["AI_STUB_ACK"] !== STUB_ACK)
    throw new Error(`AI stub refused: needs AI_STUB=1 and AI_STUB_ACK=${STUB_ACK}`);
  const keys = STUB_FORBIDDEN_KEYS.filter((k) => (env[k] ?? "") !== "");
  if (keys.length)
    throw new Error(`AI stub refused: real provider credentials set (${keys.join(", ")})`);
  if ((env["KUBERNETES_SERVICE_HOST"] ?? "") !== "")
    throw new Error("AI stub refused: running inside Kubernetes");
  const url = env["DATABASE_URL"] ?? "";
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    throw new Error("AI stub refused: DATABASE_URL is not a URL");
  }
  if (!LOOPBACK.has(host))
    throw new Error("AI stub refused: DATABASE_URL is not a Unix socket or the loopback host");
  return true;
}

/* ------------------------------------------------------------- fixtures */

type JsonSchema = {
  type?: string | string[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  prefixItems?: JsonSchema[];
  enum?: unknown[];
  const?: unknown;
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  allOf?: JsonSchema[];
  minimum?: number;
  exclusiveMinimum?: number;
  maximum?: number;
  minItems?: number;
  minLength?: number;
  maxLength?: number;
  format?: string;
  default?: unknown;
};

function fromJsonSchema(s: JsonSchema | undefined, depth = 0): unknown {
  if (!s || depth > 12) return null;
  if (s.const !== undefined) return s.const;
  if (s.enum?.length) return s.enum[0];
  if (s.default !== undefined) return s.default;
  const alt = s.anyOf ?? s.oneOf;
  if (alt?.length) {
    const nonNull = alt.find((a) => a.type !== "null") ?? alt[0];
    return fromJsonSchema(nonNull, depth + 1);
  }
  if (s.allOf?.length)
    return Object.assign({}, ...s.allOf.map((a) => fromJsonSchema(a, depth + 1) as object));
  const type = Array.isArray(s.type) ? (s.type.find((t) => t !== "null") ?? s.type[0]) : s.type;
  switch (type) {
    case "object": {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(s.properties ?? {}))
        out[k] = fromJsonSchema(v, depth + 1);
      return out;
    }
    case "array": {
      const n = Math.max(s.minItems ?? 0, s.prefixItems?.length ?? 0, 1);
      return Array.from({ length: n }, (_, i) =>
        fromJsonSchema(s.prefixItems?.[i] ?? s.items, depth + 1),
      );
    }
    case "string": {
      if (s.format === "date-time") return "2026-01-01T00:00:00.000Z";
      if (s.format === "date") return "2026-01-01";
      if (s.format === "email") return "stub@example.test";
      if (s.format === "uri" || s.format === "url") return "https://example.test/stub";
      if (s.format === "uuid") return "00000000-0000-4000-8000-000000000000";
      const base = "stub";
      const min = s.minLength ?? 0;
      const text = base.padEnd(min, "x");
      return s.maxLength !== undefined ? text.slice(0, s.maxLength) : text;
    }
    case "integer":
    case "number": {
      const lo = s.minimum ?? (s.exclusiveMinimum !== undefined ? s.exclusiveMinimum + 1 : 0);
      const v = s.maximum !== undefined ? Math.min(lo, s.maximum) : lo;
      return type === "integer" ? Math.ceil(v) : v;
    }
    case "boolean":
      return false;
    case "null":
      return null;
    default:
      return null;
  }
}

type SchemaLike<T> = { safeParse: (v: unknown) => { success: boolean; data?: T } };

/**
 * Happy-path answers per feature slug (AI_FEATURES), merged over the
 * schema-built fixture so §C walks the flow a real model would take: the JD
 * import sees a JD, the CV parse finds a synthetic candidate, scoring returns
 * a mid-range score. Synthetic values only (@example.test, no real data).
 * Still validated by the caller's schema; a feature without an entry gets the
 * plain schema-built fixture.
 */
export const STUB_FEATURE_FIXTURES: Readonly<Record<string, Record<string, unknown>>> = {
  jd_import: {
    is_job_description: true,
    not_job_description_reason: "",
    detected_title: "Senior Backend Engineer",
    purpose: "Build and run the backend services behind the hiring product.",
    responsibilities:
      "Design, build and operate TypeScript services on PostgreSQL; review code; own reliability and on-call.",
    must_have: ["TypeScript", "PostgreSQL", "Distributed systems"],
    good_to_have: ["Kubernetes"],
    qualifications: "B.Tech or equivalent experience.",
    success_factors: "Ships reliable services; raises the team's engineering bar.",
    reporting_to: "Engineering Manager",
    experience_min: 5,
    experience_max: 9,
    full_text:
      "Senior Backend Engineer. Design, build and operate TypeScript services on PostgreSQL. Must have TypeScript, PostgreSQL, distributed systems. 5-9 years.",
  },
  jd_duplicate_check: { duplicate: false, is_duplicate: false },
  resume_parse: {
    full_name: "Cutover Stub Candidate",
    email: "cutover-stub-candidate@example.test",
    phone: null,
    location: "Bengaluru",
    experience_years: 6,
    education: "B.Tech Computer Science",
    skills: ["TypeScript", "PostgreSQL", "Kubernetes"],
    current_employer: "Example Corp",
    suspected_prompt_injection: false,
  },
  candidate_score: {
    skills_score: 70,
    education_score: 70,
    matched_skills: ["TypeScript", "PostgreSQL"],
    missing_skills: [],
    rationale: "AI stub: fixed mid-range score (proves the flow, not the score).",
  },
  match_score: {
    skills_score: 70,
    education_score: 70,
    matched_skills: ["TypeScript", "PostgreSQL"],
    missing_skills: [],
    rationale: "AI stub: fixed mid-range score (proves the flow, not the score).",
  },
};

function overlay(base: unknown, over: Record<string, unknown> | undefined): unknown {
  if (!over || !base || typeof base !== "object" || Array.isArray(base)) return base;
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  // Only keys the schema knows: an override never adds fields the caller didn't ask for.
  for (const [k, v] of Object.entries(over)) if (k in out) out[k] = v;
  return out;
}

/**
 * A fixture for the caller's schema, returned only if the schema itself
 * accepts it (condition d). No schema → an empty object.
 */
export function stubFixture<T>(
  schema: SchemaLike<T> | undefined,
  feature?: string,
): { ok: true; data: T } | { ok: false } {
  if (!schema) return { ok: true, data: {} as T };
  let json: JsonSchema | undefined;
  try {
    json = z.toJSONSchema(schema as never, { unrepresentable: "any", io: "input" }) as JsonSchema;
  } catch {
    json = undefined;
  }
  const base = fromJsonSchema(json);
  const planned = overlay(base, feature ? STUB_FEATURE_FIXTURES[feature] : undefined);
  // The feature's happy path first; if the schema rejects it, the plain fixture.
  let check = schema.safeParse(planned);
  if (!check.success && planned !== base) check = schema.safeParse(base);
  return check.success ? { ok: true, data: check.data as T } : { ok: false };
}

let warned = false;
/** One loud line per process so a run's logs always show the stub was on. */
export function warnStubActive() {
  if (warned) return;
  warned = true;
  console.warn("AI STUB ACTIVE: no real AI calls (AI_STUB=1, local cut-over test only)");
}
