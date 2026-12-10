/**
 * Registers the app-side implementations @ats/pipeline reaches through kernel
 * ports (map §11 R1, L3 never imports the app): the agent port
 * (runtime.cancelStaleRequests on a stage move) and the screening-kit port
 * (assessment timeline → screening.functions). Registers at load, like
 * agent-port.server's callers, so boot.ts, the old-path shims and tests that
 * import them directly are all wired. Registering twice is safe.
 */
import { registerScreeningKitPort } from "@ats/kernel/server";
import { registerAppAgentPort } from "./agent-port.server";

registerAppAgentPort();
registerScreeningKitPort(async (input) => {
  const { prepareScreeningKitForPairing } = await import("./lib/screening-kit.server");
  return prepareScreeningKitForPairing(input);
});
