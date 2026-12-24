/**
 * The Talent pool search box, read by thesaurus and meaning only (no pattern
 * matching; docs/search-meaning-study.md §8): one phrase, the boolean form
 * (`Java AND (Kafka OR RabbitMQ) NOT intern`, src/lib/search-query.ts) with
 * every phrase read the same way and the sets combined, or a free-text search
 * ("site design engineer speaking in Spanish") read once into criteria
 * (query-understanding.server.ts) and run with its filters first.
 *
 * What it adds over a plain set of ids:
 * - relevance per candidate, so the list is ranked by how closely each person
 *   answers the query rather than by date added;
 * - notices for parts that could not run (thesaurus, meaning, the CV index),
 *   so the person sees "meaning search unavailable" instead of fewer results;
 * - every phrase of a boolean query is read (there is no cap on phrases; the
 *   200-character box bounds them), a few at a time.
 */
import { and, eq, inArray, isNull } from "drizzle-orm";

import { candidates } from "@db/schema";
import {
  evaluateSearch,
  hasNot,
  isBooleanQuery,
  parseSearchQuery,
  poolQueryText,
  searchTerms,
} from "@/lib/search-query";
import { db } from "../db";
import { log } from "../log";
import type { Understood } from "./query-understanding.server";
import type { SearchPart } from "./semantic-search.server";

export type SearchNotice =
  /** A free-text search could not be read for its meaning: searched as one phrase. */
  | "understanding_unavailable"
  | "thesaurus_unavailable"
  | "meaning_unavailable"
  | "search_failed"
  /** A boolean query whose CV lookup failed: it matches no one, and says so. */
  | "boolean_search_failed";

export type PoolSearch = {
  /**
   * semantic: one phrase (thesaurus, meaning and the CV's words); boolean: the
   * AND / OR / NOT form; understood: a free-text search read into criteria
   * (query-understanding.server.ts) — only the people it finds are listed.
   */
  mode: "semantic" | "boolean" | "understood";
  /** How a free-text search was read (mode "understood"). */
  understood?: Understood;
  /** People the CV content answers (by thesaurus or meaning). */
  ids: Set<string>;
  /** Higher is closer; only people in `ids`. */
  relevance: Map<string, number>;
  /** Parts that could not run, in a fixed order. */
  notices: SearchNotice[];
  /** Phrases read (the boolean form reads each one). */
  phrases: number;
};

/** Phrases embedded and looked up at once. */
const PHRASE_CONCURRENCY = 4;

const NOTICE_OF: Record<SearchPart, SearchNotice> = {
  thesaurus: "thesaurus_unavailable",
  meaning: "meaning_unavailable",
  index: "search_failed",
};
const NOTICE_ORDER: SearchNotice[] = [
  "understanding_unavailable",
  "boolean_search_failed",
  "search_failed",
  "meaning_unavailable",
  "thesaurus_unavailable",
];

/**
 * A failed CV lookup means different things per mode: a single phrase still
 * matches names, employers, places and skills; a boolean query matches only
 * through the CV lookup, so it finds no one and must say that instead.
 */
function noticesOf(parts: Iterable<SearchPart>, boolean = false): SearchNotice[] {
  const set = new Set(
    [...parts].map((p) =>
      boolean && p === "index" ? ("boolean_search_failed" as const) : NOTICE_OF[p],
    ),
  );
  return NOTICE_ORDER.filter((n) => set.has(n));
}

/** Relevance of a CV found only by the word itself (below any meaning match). */
const WORD_ONLY_RELEVANCE = 0.5;

/**
 * Add the people whose CV text or profile skills show the phrase under any of
 * its glossary names — the same test Aditi's counts use (expandKeyword +
 * keywordSql) — so "Deutsch" finds what "German" finds, a CV the search index
 * has not read yet (extraction queued or failed, a manual add) is still found,
 * and the pool page and Aditi agree on who mentions a term.
 */
async function withWordHits(
  orgId: string,
  phrase: string,
  relevance: Map<string, number>,
): Promise<Map<string, number>> {
  const { expandKeyword, keywordSql } = await import("./thesaurus.server");
  const k = await expandKeyword(orgId, phrase);
  let rows: { id: string }[];
  try {
    rows = await db
      .select({ id: candidates.id })
      .from(candidates)
      .where(and(eq(candidates.orgId, orgId), isNull(candidates.mergedIntoId), keywordSql(k)));
  } catch (e) {
    // The word scan is extra recall: when it fails, the meaning hits stand.
    log.warn("pool_search.word_hits_failed", { org_id: orgId, error: e as Error });
    return relevance;
  }
  if (!rows.length) return relevance;
  const out = new Map(relevance);
  for (const { id } of rows) if (!out.has(id)) out.set(id, WORD_ONLY_RELEVANCE);
  return out;
}

type PhraseHits = { relevance: Map<string, number>; unavailable: SearchPart[] };

/**
 * Everyone one phrase reaches. A spoken language ("German", "Deutsch",
 * "Spanish") reaches the people who speak it (speaksSql: the CV's language
 * section as read by AI, or a CV written in it) — never a CV that only has the
 * word, such as "Deutsche Bank" or "German banking clients". Anything else is
 * read by thesaurus and meaning, plus the CV's words under every glossary name.
 */
async function phraseHits(orgId: string, phrase: string): Promise<PhraseHits> {
  const { expandKeyword } = await import("./thesaurus.server");
  const { isLanguage, speaksSql } = await import("../candidates/spoken-language.server");
  const k = await expandKeyword(orgId, phrase);
  if (isLanguage(k)) {
    const { refreshCvLanguages } = await import("../candidates/cv-language.server");
    await refreshCvLanguages(orgId);
    const rows = await db
      .select({ id: candidates.id })
      .from(candidates)
      .where(and(eq(candidates.orgId, orgId), isNull(candidates.mergedIntoId), speaksSql(k)));
    return { relevance: new Map(rows.map((r) => [r.id, 1])), unavailable: [] };
  }
  const { semanticMatch } = await import("./semantic-search.server");
  const m = await semanticMatch(orgId, phrase);
  return { relevance: await withWordHits(orgId, phrase, m.relevance), unavailable: m.unavailable };
}

/** Run `fn` over `items`, a few at a time, keeping order. */
async function limited<T, R>(items: T[], fn: (t: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(PHRASE_CONCURRENCY, items.length) }, worker));
  return out;
}

/**
 * A free-text search read into criteria (query-understanding.server.ts) and
 * run: hard filters first (places, years, spoken languages), then every term
 * must be shown — by the term itself or one of its other wordings, each read
 * like a phrase. Undefined when the search should run as one phrase instead
 * (a single word, a glossary name, a person's name, or nothing to read).
 */
async function understoodSearch(
  orgId: string,
  text: string,
): Promise<PoolSearch | "unavailable" | undefined> {
  const { normTerm } = await import("@/lib/term-norm");
  const words = normTerm(text).split(" ").filter(Boolean);
  const { UNDERSTAND_MIN_WORDS, filteredIds, isEmptyReading, readQuery, readingFilters } =
    await import("./query-understanding.server");
  if (words.length < UNDERSTAND_MIN_WORDS) return undefined;
  const { resolveTyped } = await import("./thesaurus.server");
  // A whole phrase the glossary already names ("Radio Access Network") is one term.
  if (await resolveTyped(orgId, text).catch(() => null)) return undefined;
  const reading = await readQuery(orgId, text);
  if (!reading) return "unavailable";
  if (isEmptyReading(reading)) return undefined;
  const { where, languages } = await readingFilters(orgId, reading);
  const allowed = await filteredIds(orgId, where);
  const parts = new Set<SearchPart>();
  const { expandKeyword } = await import("./thesaurus.server");
  const perTerm = await limited(reading.terms, async (t) => {
    const forms = [t.term, ...t.alternatives];
    const hits = await limited(forms, (f) => phraseHits(orgId, f));
    const best = new Map<string, number>();
    for (const h of hits) {
      for (const p of h.unavailable) parts.add(p);
      for (const [id, r] of h.relevance) if (r > (best.get(id) ?? 0)) best.set(id, r);
    }
    const k = await expandKeyword(orgId, t.term);
    return { term: t.term, means: k.concept, alternatives: t.alternatives, best };
  });
  // Every term must be shown; relevance is the mean of the terms' best hits.
  const relevance = new Map<string, number>();
  for (const id of allowed) {
    if (!perTerm.length) {
      relevance.set(id, 1);
      continue;
    }
    let sum = 0;
    let all = true;
    for (const t of perTerm) {
      const r = t.best.get(id);
      if (r == null) {
        all = false;
        break;
      }
      sum += r;
    }
    if (all) relevance.set(id, sum / perTerm.length);
  }
  return {
    mode: "understood",
    understood: {
      terms: perTerm.map((t) => ({ term: t.term, means: t.means, alternatives: t.alternatives })),
      spokenLanguages: languages,
      places: reading.places,
      minYears: reading.minYears,
      maxYears: reading.maxYears,
    },
    ids: new Set(relevance.keys()),
    relevance,
    notices: noticesOf(parts, true),
    phrases: Math.max(1, perTerm.length),
  };
}

/**
 * Read the search box. Undefined when there is nothing to search (fewer than
 * two characters, or a boolean query with no phrase). Never throws: a failure
 * comes back as an empty result with the "search_failed" notice.
 */
export async function poolSearch(orgId: string, q: string): Promise<PoolSearch | undefined> {
  // `"java"`, “java” and `java ` search like `java` (src/lib/search-text.ts).
  const text = poolQueryText(q);
  if (text.length < 2) return undefined;
  const failed = (mode: PoolSearch["mode"], phrases: number): PoolSearch => ({
    mode,
    ids: new Set(),
    relevance: new Map(),
    notices: [mode === "boolean" ? "boolean_search_failed" : "search_failed"],
    phrases,
  });
  try {
    if (!isBooleanQuery(text)) {
      const understood = await understoodSearch(orgId, text);
      if (understood && understood !== "unavailable") return understood;
      const m = await phraseHits(orgId, text);
      return {
        mode: "semantic",
        ids: new Set(m.relevance.keys()),
        relevance: m.relevance,
        notices: [
          ...(understood === "unavailable" ? (["understanding_unavailable"] as const) : []),
          ...noticesOf(m.unavailable),
        ],
        phrases: 1,
      };
    }
    const tree = parseSearchQuery(text);
    if (!tree) return undefined;
    const terms = searchTerms(tree);
    const hits = new Map<string, Map<string, number>>();
    const parts = new Set<SearchPart>();
    await limited(terms, async (t) => {
      const m = await phraseHits(orgId, t);
      hits.set(t, m.relevance);
      for (const p of m.unavailable) parts.add(p);
    });
    const everyone = hasNot(tree)
      ? (
          await db
            .select({ id: candidates.id })
            .from(candidates)
            .where(and(eq(candidates.orgId, orgId), isNull(candidates.mergedIntoId)))
        ).map((r) => r.id)
      : [];
    const relevance = evaluateSearch(tree, hits, () => everyone);
    return {
      mode: "boolean",
      ids: new Set(relevance.keys()),
      relevance,
      notices: noticesOf(parts, true),
      phrases: terms.length,
    };
  } catch (e) {
    log.warn("pool_search.failed", { org_id: orgId, error: e as Error });
    return failed(isBooleanQuery(text) ? "boolean" : "semantic", 0);
  }
}

/** Aditi's page of a pool search. */
export const POOL_SEARCH_PAGE = 25;

/**
 * The Talent pool search box's search, for Aditi (copilot tool pool_search):
 * the same reading, the same people, so the page and Aditi never disagree.
 * CVs a job portal limits to the role they came for are counted apart and
 * never listed (as cv_keyword_search does). Rows are by relevance, then name.
 */
export async function poolSearchPage(orgId: string, query: string, offset = 0) {
  const r = await poolSearch(orgId, query);
  if (!r)
    return { understoodAs: null, total: 0, roleOnly: 0, rows: [], nextOffset: null, notices: [] };
  const ids = [...r.ids];
  const found = ids.length
    ? await db
        .select({
          id: candidates.id,
          name: candidates.fullName,
          location: candidates.location,
          experienceYears: candidates.experienceYears,
          poolUse: candidates.poolUse,
        })
        .from(candidates)
        .where(
          and(
            eq(candidates.orgId, orgId),
            isNull(candidates.mergedIntoId),
            inArray(candidates.id, ids),
          ),
        )
    : [];
  const usable = found
    .filter((c) => c.poolUse !== "role_only")
    .sort(
      (a, b) =>
        (r.relevance.get(b.id) ?? 0) - (r.relevance.get(a.id) ?? 0) || a.name.localeCompare(b.name),
    );
  const start = Math.max(0, offset);
  const page = usable.slice(start, start + POOL_SEARCH_PAGE);
  return {
    understoodAs:
      r.understood ?? (r.mode === "boolean" ? { boolean: query } : { phrase: query.trim() }),
    total: usable.length,
    roleOnly: found.length - usable.length,
    rows: page.map((c) => ({
      name: c.name,
      location: c.location,
      experienceYears: c.experienceYears == null ? null : Number(c.experienceYears),
      page: `/candidates/${c.id}`,
    })),
    nextOffset: start + page.length < usable.length ? start + page.length : null,
    notices: r.notices,
  };
}
