/**
 * Registers the app-side implementations @ats/pipeline reaches through kernel
 * ports (map §11 R1, L3 never imports the app): the agent port
 * (runtime.cancelStaleRequests on a stage move) and the screening-kit port
 * (assessment timeline → screening.functions). Registers at load, like
 * agent-port.server's callers, so boot.ts, the old-path shims and tests that
 * import them directly are all wired. Registering twice is safe.
 */
import { registerApplicationsClosePort, registerScreeningKitPort } from "@ats/kernel/server";
import { closeApplicationsForRole } from "@ats/pipeline/server";
import { registerAppAgentPort } from "./agent-port.server";
import { markWired } from "./boot-wired";

let wired = false;
/**
 * Explicit registration (called by boot.ts / the voice worker): a called named
 * import cannot be tree-shaken from the production build, unlike a bare
 * side-effect import. Idempotent; also runs at load for direct importers (tests).
 */
export function wirePipelinePorts(): void {
  if (wired) return;
  wired = true;
  markWired("pipeline-ports");
  registerAppAgentPort();
  registerScreeningKitPort(async (input) => {
    const { prepareScreeningKitForPairing } = await import("./lib/screening-kit.server");
    return prepareScreeningKitForPairing(input);
  });
  // Closing a role closes its open applications (live 0d8455a): requisitions
  // awaits this port, errors propagate (ruling 34).
  registerApplicationsClosePort(closeApplicationsForRole);
}

wirePipelinePorts();
