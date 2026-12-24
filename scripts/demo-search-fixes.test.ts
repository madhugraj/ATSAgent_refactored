/**
 * Demo fixes (2026-12): search false positives / negatives (#2),
 * Quick fit (#3) and "site design engineer speaking in Spanish" (#5).
 *
 * Runs against the disposable local database with no AI: the AI readings a
 * live search would make (how a free-text search, a role's must-haves and a
 * place are read) are stored up front in `search_readings`, exactly where the
 * live code keeps them, so these tests pin what the server does with a reading.
 * The readings themselves are judged against the live model by
 * scripts/aditi-search-eval.ts.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";

import {
  candidateCvVersions,
  candidates,
  organizations,
  requisitions,
  searchReadings,
} from "../apps/web/drizzle/schema";
import { db } from "@ats/db/server";
import { seedPlatformPacks } from "@ats/knowledge/server";
import { resolveText } from "@ats/knowledge/server";
import { poolSearch, poolSearchPage } from "../apps/web/src/server/thesaurus/pool-search.server";
import {
  isEmptyReading,
  queryKey,
  tidyReading,
  type QueryReading,
} from "../apps/web/src/server/thesaurus/query-understanding.server";
import { cvKeywordSearch } from "../apps/web/src/server/candidates/cv-language.server";
import { placeKey } from "../apps/web/src/server/candidates/place-country.server";
import {
  quickFit,
  quickFitScore,
  roleTermsKey,
} from "../apps/web/src/server/candidates/quick-fit.server";
import { SPOKEN_PREFIX } from "../apps/web/src/server/candidates/language-levels.server";

const stamp = Date.now();
let orgId = "";
const ids: Record<string, string> = {};

const SPANISH_CV =
  "Ingeniera de telecomunicaciones con experiencia en site design para redes móviles. " +
  "Trabajo en el diseño de sitios y la planificación de la red de acceso radio para los operadores de España. " +
  "Responsable de las visitas a los emplazamientos, de la documentación técnica y de la coordinación con los equipos de obra. " +
  "Experiencia con herramientas de planificación y con el despliegue de una red de fibra para un operador nacional. " +
  "Me encargo de la revisión de los planos, de las licencias y de la entrega de los informes al cliente en el plazo que se acuerda. " +
  "Trabajo en equipo y con proveedores, y participo en la mejora de los procesos de la empresa.";

const reading = (r: Partial<QueryReading>): QueryReading => ({
  kind: "criteria",
  terms: [],
  spokenLanguages: [],
  places: [],
  minYears: null,
  maxYears: null,
  ...r,
});

beforeAll(async () => {
  const url = process.env.DATABASE_URL ?? "";
  if (!["127.0.0.1", "localhost", "::1"].includes(new URL(url).hostname))
    throw new Error("Refusing non-local database");
  await seedPlatformPacks();
  const [o] = await db
    .insert(organizations)
    .values({ name: "Demo Fix Org", slug: `demo-fix-${stamp}`, status: "active" })
    .returning({ id: organizations.id });
  orgId = o!.id;
  const people: [string, string, string, number][] = [
    // Writes her CV in Spanish, about site design: a Spanish speaker by the document.
    ["Ana", "Madrid, Spain", SPANISH_CV, 6],
    // Has the words, not the language: Deutsche Bank and German clients.
    [
      "Ben",
      "Frankfurt, Germany",
      "Java developer. Delivered enterprise solutions to premier German banking clients including Deutsche Bank and Commerzbank. Project in Deutschland.",
      8,
    ],
    // States German in her languages section (read by AI: stored below as a fact).
    [
      "Clara",
      "Hanover",
      "NOC engineer. Network troubleshooting and incident management. LANGUAGES English C1, German (no level given).",
      3,
    ],
    // Site design in English; speaks no Spanish.
    [
      "Dan",
      "Vienna, Austria",
      "Runs an invented contracting company for mobile networks. Looks after hiring and training of the field crews, the yearly budget, monthly accounts for the owners and day-to-day contact with several operator customers. " +
        "Also heads the Site Design department. RF planning.",
      12,
    ],
  ];
  for (const [name, location, resumeText, years] of people) {
    const [c] = await db
      .insert(candidates)
      .values({
        orgId,
        fullName: name,
        email: `${name.toLowerCase()}-${stamp}@test.local`,
        location,
        resumeText,
        experienceYears: years,
        skills: [],
      })
      .returning({ id: candidates.id });
    ids[name] = c!.id;
  }
  // Clara's languages section, as the AI language reader stores it: German, no level.
  const german = await resolveText(orgId, "German");
  const [v] = await db
    .insert(candidateCvVersions)
    .values({ orgId, candidateId: ids["Clara"]!, source: "test", accepted: true })
    .returning({ id: candidateCvVersions.id });
  await db.execute(
    sql`insert into candidate_facts (org_id, candidate_id, version_id, kind, key, value)
        values (${orgId}::uuid, ${ids["Clara"]!}::uuid, ${v!.id}::uuid, 'lang_level',
                ${SPOKEN_PREFIX + german!.concepts[0]!}, 1)`,
  );
  // How the AI reads these searches (judged live in scripts/aditi-search-eval.ts).
  await db.insert(searchReadings).values([
    {
      orgId,
      kind: "pool_query",
      key: queryKey("site design engineer speaking in Spanish"),
      reading: reading({
        terms: [{ term: "site design engineer", alternatives: ["site design", "RF site design"] }],
        spokenLanguages: ["Spanish"],
      }),
    },
    {
      orgId,
      kind: "pool_query",
      key: queryKey("Deutsch speaker"),
      reading: reading({ spokenLanguages: ["German"] }),
    },
    {
      orgId,
      kind: "pool_query",
      key: queryKey("Deutsche Bank experience"),
      reading: reading({ terms: [{ term: "Deutsche Bank", alternatives: [] }] }),
    },
  ]);
});

afterAll(async () => {
  if (orgId) await db.delete(organizations).where(eq(organizations.id, orgId));
});

describe("#2 a language is who speaks it, not where the word appears", () => {
  test("Deutsch and German find the same speaker, never Deutsche Bank or German clients", async () => {
    for (const q of ["Deutsch", "German"]) {
      const r = await poolSearch(orgId, q);
      expect(r?.ids.has(ids["Clara"]!)).toBe(true);
      expect(r?.ids.has(ids["Ben"]!)).toBe(false);
    }
  });

  test("Aditi's keyword count agrees with the search box", async () => {
    const box = await poolSearch(orgId, "Deutsch");
    const aditi = await cvKeywordSearch(orgId, { keywords: ["Deutsch"] });
    expect(aditi.cvs).toBe(box!.ids.size);
    expect(aditi.searchedAs[0]).toMatchObject({ means: "German", spokenLanguage: true });
  });

  test("a CV written in Spanish counts as Spanish-speaking (#5)", async () => {
    const r = await poolSearch(orgId, "Spanish");
    expect(r?.ids.has(ids["Ana"]!)).toBe(true);
    expect(r?.ids.has(ids["Dan"]!)).toBe(false);
  });

  test("the company name is still found as a term when asked for", async () => {
    const r = await poolSearch(orgId, "Deutsche Bank experience");
    expect(r?.mode).toBe("understood");
    expect([...r!.ids]).toEqual([ids["Ben"]!]);
  });
});

describe("#5 free text read into criteria, filters first", () => {
  test("site design engineer speaking in Spanish finds only the Spanish-speaking site designer", async () => {
    const r = await poolSearch(orgId, "site design engineer speaking in Spanish");
    expect(r?.mode).toBe("understood");
    expect([...r!.ids]).toEqual([ids["Ana"]!]);
    expect(r?.understood).toMatchObject({ spokenLanguages: ["Spanish"] });
    expect(r?.understood?.terms[0]).toMatchObject({ term: "site design engineer" });
  });

  test("Deutsch speaker is a language filter, not a phrase", async () => {
    const r = await poolSearch(orgId, "Deutsch speaker");
    expect([...r!.ids]).toEqual([ids["Clara"]!]);
  });

  test("site design engineer alone reaches CVs saying site design (glossary)", async () => {
    const r = await poolSearch(orgId, "site design engineer");
    expect(r?.ids.has(ids["Dan"]!)).toBe(true);
    expect(r?.ids.has(ids["Ana"]!)).toBe(true);
  });

  test("Aditi's pool_search returns the box's people, with page links", async () => {
    const p = await poolSearchPage(orgId, "site design engineer speaking in Spanish");
    expect(p.total).toBe(1);
    expect(p.rows[0]).toMatchObject({ name: "Ana", page: `/candidates/${ids["Ana"]}` });
  });

  test("a reading is tidied: repeats dropped, years ordered, names searched as names", () => {
    const t = tidyReading(
      reading({
        terms: [
          { term: "RAN", alternatives: ["RAN", "radio access network", "Radio Access Network"] },
          { term: "ran", alternatives: [] },
        ],
        minYears: 8,
        maxYears: 3,
      }),
    );
    expect(t.terms).toEqual([{ term: "RAN", alternatives: ["radio access network"] }]);
    expect([t.minYears, t.maxYears]).toEqual([3, 8]);
    expect(
      isEmptyReading(reading({ kind: "name", terms: [{ term: "x", alternatives: [] }] })),
    ).toBe(true);
  });
});

describe("#3 Quick fit", () => {
  test("the role's weights decide between skills and experience", () => {
    const base = {
      mustTotal: 2,
      goodHits: 0,
      goodTotal: 0,
      experienceMin: 5,
      experienceMax: 8,
    };
    const skilled = { ...base, mustHits: 2, years: 1 };
    const seasoned = { ...base, mustHits: 0, years: 6 };
    const skillsHeavy = { weightSkills: 80, weightExperience: 10 };
    const expHeavy = { weightSkills: 10, weightExperience: 80 };
    expect(quickFitScore({ ...skilled, ...skillsHeavy }).fit).toBeGreaterThan(
      quickFitScore({ ...seasoned, ...skillsHeavy }).fit,
    );
    expect(quickFitScore({ ...seasoned, ...expHeavy }).fit).toBeGreaterThan(
      quickFitScore({ ...skilled, ...expHeavy }).fit,
    );
  });

  test("whole CV through the glossary, sentence must-haves read into terms, country known", async () => {
    const role = {
      title: "Site Design Engineer",
      location: "Oberursel, Germany",
      must: ["Hands-on experience designing mobile network sites for operators"],
      good: [],
    };
    const [r] = await db
      .insert(requisitions)
      .values({
        orgId,
        code: `DF-${stamp}`,
        title: role.title,
        location: role.location,
        mustHaveSkills: role.must,
        goodToHaveSkills: role.good,
        experienceMin: 3,
        experienceMax: 10,
      })
      .returning({ id: requisitions.id });
    await db.insert(searchReadings).values([
      {
        orgId,
        kind: "role_terms",
        key: roleTermsKey(role),
        reading: { requirements: [{ i: 0, terms: ["site design"] }], country: "Germany" },
      },
      ...(
        [
          ["Madrid, Spain", "Spain"],
          ["Frankfurt, Germany", "Germany"],
          ["Hanover", "Germany"],
          ["Vienna, Austria", "Austria"],
        ] as const
      ).map(([place, country]) => ({
        orgId,
        kind: "place_country" as const,
        key: placeKey(place),
        reading: { country },
      })),
    ]);
    const q = await quickFit(orgId, r!.id);
    expect(q.read).toBe(true);
    expect(q.country).toBe("Germany");
    const row = (n: string) => q.rows.find((x) => x.candidateId === ids[n])!;
    // "site design" sits past the first 200 characters of Dan's CV, and in Ana's Spanish one.
    expect(row("Dan").mustHits).toHaveLength(1);
    expect(row("Ana").mustHits).toHaveLength(1);
    expect(row("Ben").mustHits).toHaveLength(0);
    // Hanover has no "Germany" in it: read as a place, not as words.
    expect(row("Clara").inCountry).toBe(true);
    expect(row("Ben").inCountry).toBe(true);
    expect(row("Dan").inCountry).toBe(false);
  });
});
