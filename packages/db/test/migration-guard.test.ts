import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
// @ts-expect-error plain .mjs module without types
import { RENUMBERED, unknownMigrations } from "../scripts/migration-guard.mjs";

const shipped = readdirSync(join(import.meta.dir, "..", "drizzle", "pg-migrations")).filter((f) =>
  f.endsWith(".sql"),
);

describe("migration guard", () => {
  test("a database at or behind the image passes", () => {
    expect(unknownMigrations(shipped.slice(0, 10), shipped)).toEqual([]);
    expect(unknownMigrations([], shipped)).toEqual([]);
  });

  test("a database ahead of the image is refused, by name", () => {
    expect(unknownMigrations([...shipped, "9999_from_the_future.sql"], shipped)).toEqual([
      "9999_from_the_future.sql",
    ]);
  });

  test("renumbered prod names pass only while their replacement ships", () => {
    const old = Object.keys(RENUMBERED);
    expect(unknownMigrations(old, shipped)).toEqual([]);
    const without = shipped.filter((f) => f !== "0052_org_agreements.sql");
    expect(unknownMigrations(["0046_org_agreements.sql"], without)).toEqual([
      "0046_org_agreements.sql",
    ]);
  });

  test("every renumbered target ships in the image", () => {
    for (const target of Object.values(RENUMBERED) as string[]) expect(shipped).toContain(target);
  });
});

describe("migration guard CLI", () => {
  const { spawnSync } = require("node:child_process") as typeof import("node:child_process");
  const {
    mkdtempSync,
    symlinkSync,
    realpathSync: real,
  } = require("node:fs") as typeof import("node:fs");
  const { tmpdir } = require("node:os") as typeof import("node:os");
  const script = join(import.meta.dir, "..", "scripts", "migration-guard.mjs");
  const run = (path: string, stdin: string) =>
    spawnSync(process.execPath, [path], { input: stdin, encoding: "utf8" });

  test("refuses (exit 2) when the database is ahead, by its real path", () => {
    const r = run(script, "9999_from_the_future.sql\n");
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("9999_from_the_future.sql");
  });

  test("still refuses when invoked through a symlinked directory (no silent pass)", () => {
    const dir = mkdtempSync(join(tmpdir(), "guard-link-"));
    const link = join(dir, "scripts");
    symlinkSync(real(join(import.meta.dir, "..", "scripts")), link);
    const r = run(join(link, "migration-guard.mjs"), "9999_from_the_future.sql\n");
    expect(r.status).toBe(2);
  });

  test("passes (exit 0) with output when nothing is unknown", () => {
    const r = run(script, `${shipped[0]}\n`);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("ok:");
  });
});
