/**
 * Who speaks a language — read from what the CV means, never from the word
 * appearing somewhere in it. "German banking clients", "German Recognition"
 * or "Deutsche Bank" name the word, not a language the person speaks.
 *
 * A candidate speaks language L when any of these hold:
 *   1. the AI language reader (language-levels.server.ts) found L among the
 *      languages the CV states, with or without a level (`lang_level` facts:
 *      the level keyed by the concept id, `spoken:<id>` for any level);
 *   2. the CV reader extracted L as a claim of the candidate (concept index,
 *      sources "claim" / "ai"), for CVs the language reader has not read yet;
 *   3. the CV itself is written in L (cv_language, detected from the whole
 *      document) — someone who writes their CV in Spanish speaks Spanish.
 */
import { sql, type SQL } from "drizzle-orm";

import { candidates } from "@db/schema";
import type { Keyword } from "../thesaurus/thesaurus.server";
import { cvLanguageCode } from "./cv-language";
import { SPOKEN_PREFIX } from "./language-levels.server";

/** True when the glossary reads this keyword as a spoken language. */
export const isLanguage = (k: Pick<Keyword, "kind" | "concepts">): boolean =>
  k.kind === "language" && (k.concepts?.length ?? 0) > 0;

/** The ISO code of a language keyword's CV-document language, if detectable. */
export function languageCode(k: Pick<Keyword, "concept" | "asked">): string | null {
  return cvLanguageCode(k.concept ?? "") ?? cvLanguageCode(k.asked);
}

const uuidArray = (ids: string[]) => `{${ids.join(",")}}`;
const textArray = (xs: string[]) =>
  `{${xs.map((x) => `"${x.split("\\").join("\\\\").split('"').join('\\"')}"`).join(",")}}`;

/**
 * SQL predicate on `candidates`: the candidate speaks the language this
 * keyword names. Only for keywords where `isLanguage` holds.
 */
export function speaksSql(k: Pick<Keyword, "concept" | "asked" | "concepts">): SQL {
  const ids = k.concepts ?? [];
  const keys = [...ids, ...ids.map((id) => SPOKEN_PREFIX + id)];
  const code = languageCode(k);
  const parts: SQL[] = [
    sql`exists (select 1 from candidate_facts f
      where f.candidate_id = ${candidates.id} and f.org_id = ${candidates.orgId}
        and f.kind = 'lang_level' and f.key = any(${textArray(keys)}::text[]))`,
    sql`exists (select 1 from candidate_concepts cc
      where cc.candidate_id = ${candidates.id} and cc.org_id = ${candidates.orgId}
        and cc.source in ('claim', 'ai') and cc.concept_id = any(${uuidArray(ids)}::uuid[]))`,
  ];
  if (code) parts.push(sql`${candidates.cvLanguage} = ${code}`);
  return sql`(${sql.join(parts, sql` or `)})`;
}
