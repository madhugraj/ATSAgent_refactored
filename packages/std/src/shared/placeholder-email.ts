// Moved verbatim from apps/web/src/lib/candidates/identity-normalise.ts (live #288):
// comms (L2) needs the stand-in-address test and must not import candidates (L3).
// identity-normalise re-exports these, so candidates code is unchanged (map §11 ruling 16).
export const PLACEHOLDER_DOMAIN = "@no-email.atsiq.local";
const LEGACY_PLACEHOLDER_DOMAIN = "@import.local";

export const isPlaceholderEmail = (v: string | null | undefined) => {
  const raw = (v ?? "").trim().toLowerCase();
  return raw.endsWith(PLACEHOLDER_DOMAIN) || raw.endsWith(LEGACY_PLACEHOLDER_DOMAIN);
};
