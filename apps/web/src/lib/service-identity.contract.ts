/** Request identity on every call to a Python service (refactor plan §9 rule 3).

Every endpoint of parser, matching-ml and analytics-ml (all but the `/healthz`
probe) requires both headers and answers a generic 400 when either is
missing, repeated or malformed. Both go into every log line the service
writes for the request.

- `x-org-id`: the organisation the call is made for. A UUID, like every
  organisation id in the app and every contract's `orgId`.
- `x-request-id`: the app's correlation id for the call (the inbound
  request's trace id, or a fresh UUID outside a request). 1–128 characters
  from `A–Z a–z 0–9 . _ : -`, so it can be written into a log line as is.

This one schema is generated into each service, so the drift check covers the
header names and rules on both sides:

    services/{parser,matching-ml,analytics-ml}  ←  tools/contracts/generate.mjs  ←  this module
*/
import { z } from "zod";

export const ORG_ID_HEADER = "x-org-id";
export const REQUEST_ID_HEADER = "x-request-id";

export const ServiceRequestHeaders = z.object({
  [ORG_ID_HEADER]: z.string().uuid(),
  [REQUEST_ID_HEADER]: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/),
});

export type ServiceRequestHeaders = z.infer<typeof ServiceRequestHeaders>;
