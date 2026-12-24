/**
 * How the AI gateway signs in to the Python `ai-core` service: the service's
 * own token (its `service_tokens` row) and the two identity headers. Without
 * either there is no call and the gateway uses its TypeScript path. Off unless
 * AI_CORE_URL and AI_CORE_FEATURES are set (@ats/ai, ai-core-client.ts).
 * Imported by boot.ts and the voice worker entry.
 */
import { registerAiCorePort } from "@ats/ai/server";
import { markWired } from "./boot-wired";
import { serviceIdentityHeaders } from "./server/service-identity";

/** Called by name so the production build cannot drop it (see boot.ts). */
export function wireAiCorePort(): void {
  markWired("ai-core-port");
  registerAiCorePort(async (orgId) => {
    const identity = serviceIdentityHeaders(orgId);
    if (!identity) return null;
    const { serviceTokenFor } = await import("./server/internal-ai.server");
    const token = await serviceTokenFor("ai-core");
    return token ? { ...identity, authorization: `Bearer ${token}` } : null;
  });
}
