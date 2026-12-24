import "@tanstack/react-start/server-only";

// Load-once assertion (map §5 rule 10, ruling 40): this package must resolve
// to exactly one copy per bundle. The row-level-security org scope lives in
// an AsyncLocalStorage here (org-scope.ts). A second module copy would hide
// the middleware's withOrg from the db wrapper: every query as atsiq_app
// would see nothing, and the shadow detector would be blind. A module-level
// symbol on globalThis makes a duplicated copy fail loudly at boot instead.
const globalForAts = globalThis as typeof globalThis & {
  __atsPackageInstances?: Record<string, symbol>;
};
if (globalForAts.__atsPackageInstances?.["db"]) {
  throw new Error(
    "[ats] @ats/db loaded twice in one runtime — a duplicated module copy would split the row-level-security org scope (map §5 rule 10, ruling 40). Fix the bundler resolve/dedupe config.",
  );
}
(globalForAts.__atsPackageInstances ??= {})["db"] = Symbol("ats.db");
export * from "./schema";
export * from "./db";
export * from "./json-types/expert-brief";
export * from "./json-types/interview-plan";
export * from "./json-types/offer-check";
export * from "./json-types/panel-assessment";
export * from "./json-types/requirement-profile";
export * from "./json-types/thesaurus-check";
export * from "./json-types/vtt";
// Row-level security org scope (live 6dfb806, map §11 ruling 40): owned by
// @ats/db so every package's statements inherit it through `db`.
export * from "./org-scope";
export * from "./org-scoped-client";
export * from "./rls-shadow";
export * from "./rls-tables";
export * from "./link-scope";
// Case-insensitive exact e-mail match (live #285; moved with the leaf rule of map §11 ruling 16).
export * from "./same-email";
