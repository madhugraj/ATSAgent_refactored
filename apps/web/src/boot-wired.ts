/**
 * Which app-side kernel ports/effects actually ran their wire*() function in
 * THIS bundle. boot.ts prints the list once at startup ("boot.wired …"), and
 * scripts/worker-boot-smoke.sh asserts every expected name in the BUILT web
 * server and voice worker. That catches a registration tree-shaken out of the
 * production build, which source-level tests (boot-wiring) cannot see.
 */
const KEY = "__atsBootWired";
type G = typeof globalThis & { [KEY]?: Set<string> };

export function markWired(name: string): void {
  const g = globalThis as G;
  (g[KEY] ??= new Set()).add(name);
}

export function wiredNames(): string[] {
  return [...((globalThis as G)[KEY] ?? [])].sort();
}
