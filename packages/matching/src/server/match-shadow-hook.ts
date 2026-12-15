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

/**
 * Phase 9c "on" mode, same pattern: the app registers a serve hook that
 * returns null (synchronously, no call made) unless matching-ml is switched
 * on, and otherwise a promise of the score set to serve — the service's
 * scores, or the TypeScript scores on any failure (the hook falls back itself
 * and never rejects; scoreCandidate still catches). matching-ml returns
 * scores only: risk flags, gates and the recommendation stay in TypeScript,
 * computed from the served scores. Unregistered or null means the 9b
 * behaviour, unchanged.
 */
export type MatchScoreSet = {
  overall: number;
  skills: number;
  experience: number;
  career: number;
  impactInnovation: number;
  education: number;
  social: number;
};

export type MatchServeHook = (
  features: unknown,
  tsScores: MatchScoreSet,
) => Promise<MatchScoreSet> | null;

let serveHook: MatchServeHook | null = null;

export function registerMatchServeHook(hook: MatchServeHook | null): void {
  serveHook = hook;
}

export function matchServeHook(): MatchServeHook | null {
  return serveHook;
}

/**
 * Phase 9c analytics-ml caller for selection parity (bias.server.ts), same
 * pattern: the app registers it (apps/web/src/matching-ports.server.ts). It
 * gets the `{source, stage}` pairs the query read and the TS result, and
 * returns the result to serve: the TS result itself when the service is off
 * or in shadow (the shadow call then runs in the background), the service's
 * result when it is on, or the TS result on any failure. It never rejects;
 * selectionParity still catches. Unregistered means the TS result, unchanged.
 */
export type SelectionParityResult = {
  rows: { source: string; advanced: number; total: number; rate: number; parity: number }[];
  breaches: { source: string; advanced: number; total: number; rate: number; parity: number }[];
};

export type SelectionParityHook = (
  orgId: string,
  pairs: { source: string; stage: string }[],
  ts: SelectionParityResult,
) => Promise<SelectionParityResult>;

let selectionParityImpl: SelectionParityHook | null = null;

export function registerSelectionParityHook(hook: SelectionParityHook | null): void {
  selectionParityImpl = hook;
}

export function selectionParityHook(): SelectionParityHook | null {
  return selectionParityImpl;
}
