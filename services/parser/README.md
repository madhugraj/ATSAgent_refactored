# ats-parser-service (Phase 9b shadow)

Python shadow of the TS parser worker (`apps/web/src/server/parser/worker.ts`
in the monorepo = `src/server/parser/worker.ts` in the source repo). Same
wire (`POST /parse`, octet-stream + `x-file-name` + `Authorization: Bearer` (the `parser` service token),
`{ text }` responses, 401/413/504/422, plus 400/503 below), same extraction semantics
(hidden-text removal with the `[Hidden text removed from this document: N
characters]` marker, 15 MB cap, 30-page cap, DOCX XML cap, entity decode).

Shadow mode (refactor plan Phase 9): the TS parse stays the served result;
`apps/web/src/server/parser/shadow.ts` fires the same payload here
(`PARSER_SHADOW_URL`, off by default) and logs a hash-level diff. This
service holds no candidate data at rest — document bytes exist only inside
one request handler.

Engine: pdfminer.six with an interpreter/aggregator subclass restoring
render mode (`Tr`) and painted-background/image flags for the hidden-text
classification (see `app/extraction.py` header for the two known parity
gaps vs pdf.js). DOCX/text paths are direct ports.

Limits and isolation (9c B.7, B.8):

- Each parse runs in its own child process (`app/isolation.py`, `spawn` start
  method: a fresh interpreter, about 0.1-0.2 s of start-up). At `PARSE_LIMIT_MS`
  (default `30000`) the child is terminated, then killed if it lingers, and
  the request gets 504 `{ error: "parse timed out" }`: the work really stops.
  Bytes go to the child and text comes back over a pipe; nothing touches disk.
- `PARSE_MAX_CONCURRENT` (default `4`, minimum `1`) caps parses running at
  once. Above the cap `/parse` answers 503 `{ error: "busy" }` at once instead
  of queueing. Size it to the CPUs the service is given (one busy child uses
  about one CPU).
- A malformed `content-length` (not plain digits, e.g. `abc` or `-1`) gets
  400 `{ error: "bad request" }`, not a 500. Uvicorn's HTTP parser already
  rejects most of these itself; the check in the app covers the rest.

Gates: `uv run ruff check app tests` · `uv run mypy app` · `uv run pytest`.
Contract: `apps/web/src/lib/parser-shadow.contract.ts` → generated Pydantic
twin in `app/contracts_gen` (drift-checked in CI).

Known deviations (for the reviewer):

- Auth fails closed even with no token configured (the worker allows
  unauthenticated local dev when `PARSER_TOKEN` is unset and undeployed).
- PDF `painted_background` is a per-page aggregate (pdf.js evaluates it per
  show-text op in stream order).

Request identity (9c B.6, plan §9 rule 3): every call but `GET /healthz` must
send `x-org-id` (a UUID) and `x-request-id` (1–128 of `A-Z a-z 0-9 . _ : -`),
or it gets a generic 400 `{ error: "bad request" }`. Both ids end every log
line written for the request. See `app/request_identity.py`; the header rules
come from `apps/web/src/lib/service-identity.contract.ts` (drift-checked).
