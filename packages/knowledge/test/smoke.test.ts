import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

// The package keeps its dual entry points (ruling 33 skeleton).
describe("@ats/knowledge", () => {
  test("declares ./shared and ./server exports", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    expect(pkg.name).toBe("@ats/knowledge");
    expect(Object.keys(pkg.exports).sort()).toEqual(["./server", "./shared"]);
  });
  test("the shared entry loads (browser-safe, no server-only marker)", async () => {
    expect(await import("../src/shared/index")).toBeTruthy();
  });
});
