/**
 * The app's registrations for @ats/std: the 9b parser shadow comparator
 * (app-side scaffolding, ruling 31) as std's parse-shadow hook. Registers at
 * load; imported by boot.ts and the voice worker entry.
 */
import { registerParseShadowHook } from "@ats/std/server";

registerParseShadowHook(async (filename, bytes, text) => {
  const { shadowParseCompare } = await import("./server/parser/shadow");
  await shadowParseCompare(filename, bytes, text);
});
