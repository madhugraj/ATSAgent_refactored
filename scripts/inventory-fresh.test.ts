/**
 * docs/refactor/inventory.csv must match a fresh regeneration (PR review
 * 2026-12-10: it drifted after the moves). Rebuilds it from graph.json, the
 * domains.mjs rules and where each file lives now (shims, packages/), and
 * fails on any difference, unmapped file or file that vanished. Fix:
 *   node scripts/refactor/inventory.mjs   (then commit the CSV)
 */
import { spawnSync } from "node:child_process";
import { join } from "node:path";

test("inventory.csv matches a fresh regeneration", () => {
  const r = spawnSync("node", [join(import.meta.dir, "refactor/inventory.mjs"), "--check"], {
    encoding: "utf8",
  });
  expect(r.stderr.trim()).toBe("");
  expect(r.status).toBe(0);
});
