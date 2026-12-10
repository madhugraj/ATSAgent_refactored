/**
 * Registers voice's implementations of the kernel ports interviews calls
 * (phase6-runbook §0d: L3 interviews never imports L4 voice). Registers at
 * load; imported by boot.ts and the voice worker entry. The scheduling-request
 * module is loaded lazily on first call, as the old dynamic import did.
 */
import { registerSchedulingCallPort } from "@ats/kernel/server";

registerSchedulingCallPort(async (input) => {
  const { requestSchedulingCall } = await import("./scheduling-request.server");
  return requestSchedulingCall(input);
});
