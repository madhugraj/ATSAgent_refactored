// Ruling 38 (2026-12-11, product owner): the live source of truth is
// origin/dev/combined, the branch prod is deployed from (55 commits ahead of
// live main at the ruling). sync.mjs, parity.mjs (including --cutover and the
// migration check) all read this ref unless --to/--ref overrides it.
export const SOURCE_REF = "origin/dev/combined";
