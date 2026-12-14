/**
 * Phase 9c B.6 (plan §9 rule 3): the `x-org-id` and `x-request-id` headers
 * every call to a Python service carries. The services refuse a call without
 * both (generic 400) and write both into every log line for the call.
 *
 * - The org id is the one the caller already holds for the work. It goes only
 *   into this header on the internal call, never into a log line here.
 * - The request id is the inbound request's trace id (the `x-request-id` the
 *   app returns to its own caller), so the service's lines join the app's;
 *   outside a request (a background job) it is a fresh UUID per call.
 *
 * Null when the org id is missing or not a UUID: the caller then makes no
 * call (shadow) or serves the TypeScript result (on), since the service
 * would refuse it.
 */
import { currentRequest } from "@ats/observability/server";

import {
  ORG_ID_HEADER,
  REQUEST_ID_HEADER,
  ServiceRequestHeaders,
} from "../lib/service-identity.contract";

export function serviceIdentityHeaders(orgId: unknown): Record<string, string> | null {
  const parsed = ServiceRequestHeaders.safeParse({
    [ORG_ID_HEADER]: orgId,
    [REQUEST_ID_HEADER]: currentRequest()?.traceId ?? crypto.randomUUID(),
  });
  return parsed.success ? { ...parsed.data } : null;
}
