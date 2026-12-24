/**
 * Synthetic inputs for the matching-ml parity check: a seeded generator, and
 * hand-written model answers for the eval:matching scenarios (no live AI call).
 * No real candidate, company or requisition is used anywhere.
 */
import type {
  CandidateInputShape,
  CustomDimension,
  JdInputShape,
  Weights,
} from "../../packages/matching/src/server/matching.server";

export type ParityCase = {
  requisition: string;
  /** What the case exercises; the report breaks the marks down by it. */
  segment: "eval" | "history from the model" | "history on file";
  now: number;
  jd: JdInputShape;
  candidate: CandidateInputShape;
  weights: Weights;
  customDimensions: CustomDimension[];
  includeSocial: boolean;
  /** The model's raw JSON; the scorer's own zod schema parses it. */
  answer: Record<string, unknown>;
};

/** mulberry32: small, seeded, the same sequence on every machine. */
function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1));
  return {
    next,
    int,
    chance: (p: number) => next() < p,
    pick: <T>(xs: readonly T[]): T => xs[int(0, xs.length - 1)]!,
  };
}
type Rng = ReturnType<typeof rng>;

const COMPANIES = [
  "Acme",
  "Acme Pvt. Ltd.",
  "ACME Private Limited",
  "Globex Corp",
  "Globex Corporation",
  "Initech, Inc.",
  "Initech",
  "Café Umbrella GmbH",
  "Umbrella Co.",
  "Éco Limited",
  "ßeta Coß",
  "株式会社",
  "Stark-Wayne LLP",
  "Company",
  "",
] as const;

const TITLES = [
  "Intern",
  "Graduate Trainee",
  "Junior Developer",
  "Jr. Analyst",
  "Software Engineer",
  "SDE 2",
  "SDEIII",
  "Sr. Consultant",
  "Senior Engineer",
  "Team Lead",
  "Engineering Manager",
  "Senior Manager",
  "Director",
  "VP Engineering",
  "Co-Founder",
  "Ingénieur",
  "éengineer",
  "Teacher",
  "",
] as const;

const MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sept Oct Nov Dec".split(" ");
const LONG =
  "January February March April May June July August September October November December";

/** A month index (year * 12 + month) in one of the formats CVs use. */
function dateText(r: Rng, index: number): string {
  const [y, m] = [Math.floor(index / 12), index % 12];
  const mm = String(m + 1).padStart(2, "0");
  return r.pick([
    `${y}-${mm}`,
    `${y}-${mm}`,
    `${y}-${mm}-15`,
    `${mm}/${y}`,
    `${m + 1}.${y}`,
    `${MONTHS[m]} ${y}`,
    `${LONG.split(" ")[m]}, ${y}`,
    `${y}`,
    `${y}/13`,
  ]);
}

function history(r: Rng, now: number) {
  if (r.chance(0.06)) return [];
  const nowIndex = new Date(now).getUTCFullYear() * 12 + new Date(now).getUTCMonth();
  let at = nowIndex - r.int(3, 300);
  const rows: Record<string, unknown>[] = [];
  const shortStints = r.chance(0.3);
  const steady = r.chance(0.3) ? r.pick(COMPANIES) : null;
  for (let i = 0, n = r.int(1, 8); i < n && at <= nowIndex + 2; i++) {
    const end = at + (shortStints ? r.int(0, 14) : r.int(4, 70));
    const current = end >= nowIndex || r.chance(0.04);
    rows.push({
      company: r.chance(0.03) ? null : (steady ?? r.pick(COMPANIES)),
      title: r.chance(0.03) ? null : r.pick(TITLES),
      start: r.chance(0.04) ? r.pick([null, "unknown", "1949", "٢٠٢٠", "2099"]) : dateText(r, at),
      end: current
        ? r.pick([null, null, "", "Present", "Till Date", "current"])
        : r.chance(0.03)
          ? "unknown"
          : dateText(r, end),
    });
    at = end + (r.chance(0.3) ? r.int(2, 20) : r.int(-3, 2));
  }
  return r.chance(0.2) ? rows.reverse() : rows;
}

/** A model score: mostly whole numbers, sometimes a half, a decimal, text or nonsense. */
function modelScore(r: Rng, level: number): unknown {
  const n = Math.max(0, Math.min(100, level + r.int(-25, 25)));
  if (r.chance(0.85)) return n;
  return r.pick<unknown>([n + 0.5, n + r.next(), String(n), 140, -5, null, "n/a", undefined]);
}

function weightsFor(r: Rng): Weights {
  const keys = ["skills", "experience", "career", "impact", "education", "social"] as const;
  const kind = r.next();
  if (kind < 0.35)
    return { skills: 40, experience: 15, career: 10, impact: 10, education: 10, social: 15 };
  const w = Object.fromEntries(keys.map((k) => [k, r.chance(0.15) ? 0 : r.int(1, 45)]));
  if (kind > 0.97) for (const k of keys) w[k] = 0;
  else if (kind > 0.75) for (const k of keys) w[k] = Math.round(w[k]! * 3.7) / 10;
  return w as Weights;
}

function customFor(r: Rng): CustomDimension[] {
  if (r.chance(0.5)) return [];
  return Array.from({ length: r.int(1, 4) }, (_, i) => ({
    key: `dim_${i}`,
    label: `Dimension ${i}`,
    hint: "synthetic",
    weight: r.chance(0.1) ? r.pick([-10, 0, 0.1, 7.3]) : r.int(1, 30),
  }));
}

function bandFor(r: Rng): { experienceMin: number; experienceMax: number } {
  const min = r.pick([0, 0, 1, 2, 3, 5, 8, 12]);
  // "7+ years" is stored with no maximum: null, or 0 below the minimum.
  const max = r.chance(0.2) ? (r.chance(0.5) ? 0 : (null as unknown as number)) : min + r.int(0, 5);
  return { experienceMin: min, experienceMax: max };
}

const signal = (
  provider: "github" | "linkedin" | "writing",
  score: number,
  status: "ok" | "unavailable",
) => ({ provider, profile_url: null, handle: null, score, signals: {}, rationale: "", status });

/** Requisitions of 5–45 candidates; half score history on file, half the model's extraction. */
export function syntheticCases(seed: number, requisitions: number): ParityCase[] {
  const cases: ParityCase[] = [];
  for (let q = 0; q < requisitions; q++) {
    const r = rng(seed * 100_003 + q);
    // Any instant in 2024–2027, sometimes exactly on a month boundary.
    const now = r.chance(0.1)
      ? Date.UTC(r.int(2024, 2027), r.int(0, 11), 1)
      : Date.UTC(2024, 0, 1) + Math.floor(r.next() * 4 * 365 * 86_400_000);
    const onFile = q % 2 === 1;
    const jd: JdInputShape = {
      title: "Synthetic role",
      mustHave: [],
      goodToHave: [],
      ...bandFor(r),
    };
    const weights = weightsFor(r);
    const customDimensions = customFor(r);
    for (let c = 0, n = r.int(5, 45); c < n; c++) {
      const level = r.int(35, 100);
      const rows = history(r, now);
      const band = jd.experienceMin;
      cases.push({
        requisition: `r${q}`,
        segment: onFile && rows.length ? "history on file" : "history from the model",
        now,
        jd,
        candidate: {
          name: "Synthetic candidate",
          skills: [],
          experienceYears: Math.max(0, band + r.int(-40, 90) / 10),
          employmentHistory: onFile
            ? (rows as unknown as NonNullable<CandidateInputShape["employmentHistory"]>)
            : null,
          cachedSocial: [
            signal("github", r.int(0, 100), r.chance(0.7) ? "ok" : "unavailable"),
            signal("linkedin", r.int(0, 100), r.chance(0.6) ? "ok" : "unavailable"),
            signal("writing", r.int(0, 100), r.chance(0.3) ? "ok" : "unavailable"),
          ],
        },
        weights,
        customDimensions,
        includeSocial: r.chance(0.8),
        answer: {
          skills_score: modelScore(r, level),
          education_score: modelScore(r, level),
          impact_score: modelScore(r, level),
          innovation_score: modelScore(r, level),
          // With history on file the prompt tells the model not to return it.
          ...(onFile ? {} : { employment_history: rows }),
          skill_recency_years: r.pick([null, 0, 0, 1, 2.5, 3, 3.04, 3.05, 4, 7, undefined]),
          suspected_prompt_injection: r.chance(0.02),
          experience_fit: r.chance(0.9) ? "within" : "overqualified",
          direction_fit: r.chance(0.9) ? "aligned" : "different_direction",
          additional_scores: customDimensions.flatMap((d) =>
            r.chance(0.08)
              ? []
              : Array.from({ length: r.chance(0.05) ? 2 : 1 }, () => ({
                  key: d.key,
                  score: modelScore(r, level),
                  evidence: "synthetic",
                })),
          ),
        },
      });
    }
  }
  return cases;
}

const job = (company: string, title: string, start: string, end: string | null) => ({
  company,
  title,
  start,
  end,
});

/**
 * One plausible model answer per eval:matching scenario, keyed by a distinct
 * part of its name. They stand in for the live model, so they prove that the
 * arithmetic and the gates keep each verdict with the service's scores; they
 * say nothing about the model's own judgement (`bun run eval:matching` does).
 */
const SCENARIO_ANSWERS: [string, Record<string, unknown>][] = [
  [
    "research VP is overqualified",
    {
      skills_score: 92,
      education_score: 95,
      impact_score: 90,
      innovation_score: 88,
      skill_recency_years: 0,
      experience_fit: "overqualified",
      employment_history: [
        job("Yavar Techworks", "VP, AI Research", "2021", null),
        job("", "Senior AI Architect", "2015", "2021"),
        job("", "Principal Engineer", "2008", "2015"),
      ],
    },
  ],
  [
    "fresher the internship wants",
    {
      skills_score: 85,
      education_score: 90,
      impact_score: 55,
      innovation_score: 45,
      skill_recency_years: 0,
      employment_history: [],
    },
  ],
  [
    "3-year developer reads as underqualified",
    {
      skills_score: 72,
      education_score: 80,
      impact_score: 45,
      innovation_score: 20,
      skill_recency_years: 0,
      experience_fit: "underqualified",
      employment_history: [job("", "Backend Developer", "2023", null)],
    },
  ],
  [
    "ask breaks the band ceiling",
    {
      skills_score: 95,
      education_score: 85,
      impact_score: 85,
      innovation_score: 40,
      skill_recency_years: 0,
      employment_history: [
        job("", "Senior Backend Engineer", "2022", null),
        job("", "Backend Engineer", "2020", "2022"),
      ],
    },
  ],
  [
    "AI-focused career against a backend JD",
    {
      skills_score: 78,
      education_score: 80,
      impact_score: 80,
      innovation_score: 70,
      skill_recency_years: 0,
      direction_fit: "different_direction",
      employment_history: [job("", "AI Engineer", "2025", null)],
    },
  ],
  [
    "inflated title does not inflate",
    {
      skills_score: 25,
      education_score: 60,
      impact_score: 10,
      innovation_score: 5,
      skill_recency_years: 0,
      experience_fit: "underqualified",
      employment_history: [job("", "Data Science Manager", "2025", null)],
    },
  ],
  [
    "listed skills without evidence",
    {
      skills_score: 15,
      education_score: 40,
      impact_score: 15,
      innovation_score: 10,
      skill_recency_years: null,
      direction_fit: "different_direction",
      employment_history: [job("", "Mechanical Design Engineer", "2023", null)],
    },
  ],
  [
    "claimed pivot does not change",
    {
      skills_score: 35,
      education_score: 75,
      impact_score: 40,
      innovation_score: 15,
      skill_recency_years: 2,
      direction_fit: "different_direction",
      employment_history: [
        job("", "QA Lead", "2021", null),
        job("", "Senior Test Engineer", "2018", "2021"),
        job("", "Test Engineer", "2017", "2018"),
      ],
    },
  ],
  [
    "own dimension is scored with evidence",
    {
      skills_score: 94,
      education_score: 85,
      impact_score: 85,
      innovation_score: 90,
      skill_recency_years: 0,
      employment_history: [
        job("", "Senior Backend Engineer", "2022", null),
        job("", "Backend Engineer", "2020", "2022"),
      ],
      additional_scores: [
        { key: "open_source", score: 92, evidence: "Maintains an npm package; upstream patches" },
      ],
    },
  ],
];

/** The answer for a scenario, or null when a new scenario has none yet (the run then fails). */
export function scenarioAnswer(name: string): Record<string, unknown> | null {
  return SCENARIO_ANSWERS.find(([part]) => name.includes(part))?.[1] ?? null;
}
