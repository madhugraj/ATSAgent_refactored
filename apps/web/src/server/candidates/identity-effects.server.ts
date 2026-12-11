/**
 * Registers the app's candidate identity + CV-version effects with
 * @ats/candidates (port in packages/candidates/src/server/identity-effects.ts).
 * Registers at load, like org-profile.server / desk.server, so every module
 * that reaches intake or public apply — boot.ts, the server-fn wrappers and
 * tests that import them directly — is wired without depending on boot order.
 */
import { registerCandidateIdentityEffects } from "@ats/candidates/server";
import {
  computeIdentityKeys,
  enqueueMergeSuggestion,
  insertCandidateKeys,
  legacyIdentityLookup,
  lookupKeyOwners,
  resolveIdentity,
} from "./identity.server";
import { recordCvVersion } from "./versions.server";
import { markWired } from "../../boot-wired";

let wired = false;
/**
 * Explicit registration (called by boot.ts / the voice worker): a called named
 * import cannot be tree-shaken from the production build, unlike a bare
 * side-effect import. Idempotent; also runs at load for direct importers (tests).
 */
export function wireCandidateIdentityEffects(): void {
  if (wired) return;
  wired = true;
  markWired("candidate-identity-effects");
  registerCandidateIdentityEffects({
    computeIdentityKeys,
    resolveIdentity,
    insertCandidateKeys,
    lookupKeyOwners,
    legacyIdentityLookup,
    enqueueMergeSuggestion,
    recordCvVersion,
  });
}

wireCandidateIdentityEffects();
