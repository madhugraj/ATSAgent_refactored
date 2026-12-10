/**
 * Candidate identity + CV-version effects the intake core needs from the app
 * (live 60c03b7 wired ingestCandidate to src/server/candidates/identity.server
 * and versions.server, which still live in apps/web). This L3 package never
 * imports upward, so the composition root (apps/web/src/boot.ts) registers the
 * app's implementations here — same contract as @ats/org's run effects.
 *
 * Unlike optional run effects, identity resolution is part of intake's
 * correctness (dedupe), so a missing registration fails loudly.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */
export type IdentityNewKey = { keyType: any; keyValue: string };

export type CandidateIdentityEffects = {
  computeIdentityKeys: (input: {
    fullName: string;
    email: string;
    phone: string | null;
    linkedinUrl: string | null;
    githubUrl: string | null;
    fileHash: string | null;
  }) => IdentityNewKey[];
  resolveIdentity: (input: any, exec?: any) => Promise<any>;
  insertCandidateKeys: (
    exec: any,
    orgId: string,
    candidateId: string,
    keys: IdentityNewKey[],
  ) => Promise<void>;
  lookupKeyOwners: (
    exec: any,
    orgId: string,
    keys: IdentityNewKey[],
  ) => Promise<{ candidateId: string }[]>;
  legacyIdentityLookup: (
    exec: any,
    orgId: string,
    input: { email: string; linkedinUrl?: string | null },
  ) => Promise<{ id: string } | null | undefined>;
  enqueueMergeSuggestion: (input: {
    orgId: string;
    existingId: string;
    newcomerId: string;
    score: number;
    reasons: { signal: string; detail: string }[];
  }) => Promise<unknown>;
  recordCvVersion: (input: {
    orgId: string;
    candidateId: string;
    requisitionId?: string | null;
    source: string;
    fileHash?: string | null;
    filePath?: string | null;
    fileName?: string | null;
    parsedText: string;
    accepted?: boolean;
  }) => Promise<unknown>;
};
/* eslint-enable @typescript-eslint/no-explicit-any */

let effects: CandidateIdentityEffects | null = null;

/** Register the app's identity/version implementations (apps/web/src/boot.ts). */
export function registerCandidateIdentityEffects(fx: CandidateIdentityEffects | null): void {
  effects = fx;
}

/** The registered effects; throws when boot has not wired them. */
export function candidateIdentityEffects(): CandidateIdentityEffects {
  if (!effects) {
    throw new Error(
      "@ats/candidates: candidate identity effects are not registered (apps/web/src/boot.ts).",
    );
  }
  return effects;
}
