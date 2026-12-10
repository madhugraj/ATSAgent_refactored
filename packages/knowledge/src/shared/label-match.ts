/**
 * Label matching for the concept index (ruling 33): tokens that keep C++,
 * CI/CD and Node.js whole, and a whole-phrase matcher over concept labels.
 * Pure; moved verbatim from apps/web/src/server/candidates/concept-index.server.ts.
 */

/** Words of a text as label-comparable tokens (keeps C++, CI/CD, Node.js whole). */
export function labelTokens(text: string): string[] {
  return (
    text
      .normalize("NFD")
      .replace(/\p{M}+/gu, "")
      .match(/[\p{L}\p{N}][\p{L}\p{N}+#./&-]*/gu) ?? []
  ).map((t) => t.replace(/[./&-]+$/, ""));
}

/** Concepts whose label appears as a whole phrase in a text (the given labels only). */
export function labelMatcher(
  labels: { concept_id: string; text: string; case_sensitive: boolean }[],
): (text: string) => Set<string> {
  const ci = new Map<string, Set<string>>();
  const cs = new Map<string, Set<string>>();
  let maxN = 1;
  for (const l of labels) {
    const toks = labelTokens(l.text);
    if (!toks.length) continue;
    maxN = Math.max(maxN, toks.length);
    const map = l.case_sensitive ? cs : ci;
    const key = l.case_sensitive ? toks.join(" ") : toks.join(" ").toLowerCase();
    const set = map.get(key) ?? new Set<string>();
    set.add(l.concept_id);
    map.set(key, set);
  }
  maxN = Math.min(maxN, 6);
  return (text) => {
    const out = new Set<string>();
    const whole = labelTokens(text);
    const parts = whole.flatMap((t) => t.split(/[/&]+/).filter(Boolean));
    for (const toks of parts.length === whole.length ? [whole] : [whole, parts]) {
      const lower = toks.map((t) => t.toLowerCase());
      for (let i = 0; i < toks.length; i++)
        for (let n = 1; n <= maxN && i + n <= toks.length; n++) {
          for (const id of cs.get(toks.slice(i, i + n).join(" ")) ?? []) out.add(id);
          for (const id of ci.get(lower.slice(i, i + n).join(" ")) ?? []) out.add(id);
        }
    }
    return out;
  };
}
