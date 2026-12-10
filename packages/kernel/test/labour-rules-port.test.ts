/**
 * Kernel labour-rules port (V3): @ats/org reads the approved labour rules
 * through it. Unregistered FAILS LOUD outside tests (throws), so no agent runs
 * on a context silently missing the approved rules. No database needed.
 */
import { afterEach, expect, test } from "bun:test";

import { labourRulesPort, registerLabourRulesPort } from "../src/server/ports";

const NODE_ENV = process.env.NODE_ENV;
afterEach(() => {
  if (NODE_ENV === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = NODE_ENV;
  registerLabourRulesPort(null);
});

test("a registered implementation answers", async () => {
  registerLabourRulesPort(async (org) => [`• Labour rule (${org})`]);
  expect(await labourRulesPort()("o1")).toEqual(["• Labour rule (o1)"]);
});

test("unregistered in production: throws, never drops the rules silently", async () => {
  process.env.NODE_ENV = "production";
  await expect(labourRulesPort()("o1")).rejects.toThrow(/not registered/);
});

test("unregistered under NODE_ENV=test: no rules", async () => {
  process.env.NODE_ENV = "test";
  expect(await labourRulesPort()("o1")).toEqual([]);
});
