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

registerCandidateIdentityEffects({
  computeIdentityKeys,
  resolveIdentity,
  insertCandidateKeys,
  lookupKeyOwners,
  legacyIdentityLookup,
  enqueueMergeSuggestion,
  recordCvVersion,
});
