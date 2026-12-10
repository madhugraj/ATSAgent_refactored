/**
 * Kernel desk-roles port (map §11 ruling 12): the pipeline asks which roles
 * are run from the hiring desk through this port. Unregistered must FAIL SAFE
 * outside tests — every role counts as a desk role, so nothing is
 * auto-shortlisted and no "you're shortlisted" e-mail or prep job starts.
 * No database needed.
 */
import { afterEach, expect, test } from "bun:test";

import { deskRolesPort, registerDeskRolesPort } from "../src/server/ports";

const NODE_ENV = process.env.NODE_ENV;
afterEach(() => {
  if (NODE_ENV === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = NODE_ENV;
  registerDeskRolesPort(null);
});

test("a registered implementation answers", async () => {
  registerDeskRolesPort(async (_org, ids) => new Set(ids.filter((id) => id === "desk")));
  expect([...(await deskRolesPort()("org", ["desk", "plain"]))]).toEqual(["desk"]);
});

test("unregistered in production: every role is a desk role (suppresses, never starts)", async () => {
  registerDeskRolesPort(null);
  process.env.NODE_ENV = "production";
  const out = await deskRolesPort()("org", ["r1", "r2", ""]);
  expect([...out].sort()).toEqual(["r1", "r2"]);
});

test("unregistered under NODE_ENV=test: no desk roles (pre-desk behaviour)", async () => {
  registerDeskRolesPort(null);
  process.env.NODE_ENV = "test";
  expect((await deskRolesPort()("org", ["r1"])).size).toBe(0);
});
