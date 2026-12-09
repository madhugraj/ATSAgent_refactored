import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

// The package keeps its dual entry points, and the shared entry stays
// browser-safe (the stage vocabulary the UI imports).
describe("@ats/pipeline", () => {
  test("declares ./shared and ./server exports", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    expect(pkg.name).toBe("@ats/pipeline");
    expect(Object.keys(pkg.exports).sort()).toEqual(["./server", "./shared"]);
  });
  test("the shared entry exposes the stage vocabulary", async () => {
    const shared = await import("../src/shared/index");
    expect(typeof shared.canMove).toBe("function");
    expect(shared.STAGE_LABEL).toBeTruthy();
  });
});
