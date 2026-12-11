/**
 * The app's registrations for @ats/std: the 9b parser shadow comparator
 * (app-side scaffolding, ruling 31) as std's parse-shadow hook. Registers at
 * load; imported by boot.ts and the voice worker entry.
 */
import { registerParseShadowHook } from "@ats/std/server";
import { markWired } from "./boot-wired";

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
  registerParseShadowHook(async (filename, bytes, text) => {
    const { shadowParseCompare } = await import("./server/parser/shadow");
    await shadowParseCompare(filename, bytes, text);
  });
}

wireStdPorts();
