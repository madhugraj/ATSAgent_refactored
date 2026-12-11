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
