/**
 * The app's registrations for @ats/std: the 9b parser shadow comparator
 * (app-side scaffolding, ruling 31) as std's parse-shadow hook, and the 9c
 * "on" path as its parse-serve hook. Registers at load; imported by boot.ts
 * and the voice worker entry.
 */
import {
  registerParseServeHook,
  registerParseShadowHook,
  type ParseServeHook,
  type ParseShadowHook,
} from "@ats/std/server";
import { markWired } from "./boot-wired";
import type { ShadowDeps } from "./server/parser/shadow";
import { serviceConfig } from "./server/service-mode";

/**
 * The two hooks std calls. The caller's org id (attachmentText's `orgId`
 * option) wins over the org in scope (parseOrgId). `deps` is the token and
 * fetch, injectable for tests; production uses the defaults.
 */
export function parseHooks(deps: Omit<ShadowDeps, "orgId"> = {}): {
  shadow: ParseShadowHook;
  serve: ParseServeHook;
} {
  return {
    shadow: async (filename, bytes, text, options) => {
      const { shadowParseCompare, parseOrgId } = await import("./server/parser/shadow");
      await shadowParseCompare(filename, bytes, text, {
        ...deps,
        orgId: parseOrgId(options?.orgId),
      });
    },
    // Null (no call, the shadow runs) unless PARSER_SERVICE_MODE=on.
    serve: (filename, bytes, text, options) => {
      if (serviceConfig("parser").mode !== "on") return null;
      return import("./server/parser/shadow").then(({ parseServe, parseOrgId }) =>
        parseServe(filename, bytes, text, { ...deps, orgId: parseOrgId(options?.orgId) }),
      );
    },
  };
}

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
  const hooks = parseHooks();
  registerParseShadowHook(hooks.shadow);
  registerParseServeHook(hooks.serve);
}

wireStdPorts();
