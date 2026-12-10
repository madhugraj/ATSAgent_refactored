/**
 * Kernel scheduling-call port (phase6-runbook §0d): interviews' slot offers ask
 * voice for the AI scheduling call through it. Unregistered returns null and
 * the caller e-mails the link instead. No database needed.
 */
import { afterEach, expect, test } from "bun:test";

import { registerSchedulingCallPort, schedulingCallPort } from "../src/server/ports";

afterEach(() => registerSchedulingCallPort(null));

test("a registered implementation answers", async () => {
  const dueAt = new Date(0);
  registerSchedulingCallPort(async (i) => ({ callId: `c-${i.applicationId}`, dueAt, options: 2 }));
  const port = schedulingCallPort();
  expect(
    await port!({
      orgId: "o",
      applicationId: "a",
      requestedBy: null,
      requestedRunId: null,
      actor: "user:x",
    }),
  ).toEqual({ callId: "c-a", dueAt, options: 2 });
});

test("unregistered: null (the caller falls back to e-mailing the link)", () => {
  expect(schedulingCallPort()).toBeNull();
});
