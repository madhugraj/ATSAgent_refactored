/**
 * Registers voice's implementations of the kernel ports interviews calls
 * (phase6-runbook §0d: L3 interviews never imports L4 voice). Registers at
 * load; imported by boot.ts and the voice worker entry. The scheduling-request
 * module is loaded lazily on first call, as the old dynamic import did.
 */
import { registerSchedulingCallPort } from "@ats/kernel/server";
import { markWired } from "../../boot-wired";

let wired = false;
/**
 * Explicit registration (called by boot.ts / the voice worker): a called named
 * import cannot be tree-shaken from the production build, unlike a bare
 * side-effect import. Idempotent; also runs at load for direct importers (tests).
 */
export function wireVoicePorts(): void {
  if (wired) return;
  wired = true;
  markWired("scheduling-call-port");
  registerSchedulingCallPort(async (input) => {
    const { requestSchedulingCall } = await import("./scheduling-request.server");
    return requestSchedulingCall(input);
  });
}

wireVoicePorts();
