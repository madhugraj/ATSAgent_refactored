/**
 * The Phase 9b matching shadow, as a hook matching owns (ruling 31): the
 * shadow comparator stays app-side (apps/web/src/server/matching/shadow.ts,
 * temporary 9b scaffolding) and the app registers it
 * (apps/web/src/matching-ports.server.ts). scoreCandidate calls the hook
 * fire-and-forget; unregistered means no shadow comparison, which is also
 * what an unset MATCHING_SHADOW_URL means. Never affects the served score.
 */
export type MatchShadowHook = (features: unknown, tsScores: unknown) => Promise<void>;

let shadowHook: MatchShadowHook | null = null;

export function registerMatchShadowHook(hook: MatchShadowHook | null): void {
  shadowHook = hook;
}

export function matchShadowHook(): MatchShadowHook | null {
  return shadowHook;
}
