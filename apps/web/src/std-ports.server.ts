/**
 * The app's registrations for @ats/std: the 9b parser shadow comparator
 * (app-side scaffolding, ruling 31) as std's parse-shadow hook, and the 9c
 * "on" path as its parse-serve hook. Registers at load; imported by boot.ts
 * and the voice worker entry.
 */
import { registerParseServeHook, registerParseShadowHook } from "@ats/std/server";
import { markWired } from "./boot-wired";
import { serviceConfig } from "./server/service-mode";

let wired = false;
/**
 * Explicit registration (called by boot.ts / the voice worker): a called named
 * import cannot be tree-shaken from the production build, unlike a bare
 * side-effect import. Idempotent; also runs at load for direct importers (tests).
 */
export function wireStdPorts(): void {
  if (wired) return;
  wired = true;
  markWired("parse-shadow-hook");
  registerParseShadowHook(async (filename, bytes, text, orgId) => {
    const { shadowParseCompare } = await import("./server/parser/shadow");
    await shadowParseCompare(filename, bytes, text, orgId ? { orgId: async () => orgId } : {});
  });
  // Null (no call, the shadow above runs) unless PARSER_SERVICE_MODE=on.
  registerParseServeHook((filename, bytes, text, orgId) => {
    if (serviceConfig("parser").mode !== "on") return null;
    return import("./server/parser/shadow").then(({ parseServe }) =>
      parseServe(filename, bytes, text, orgId ? { orgId: async () => orgId } : {}),
    );
  });
}

wireStdPorts();
