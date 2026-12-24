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
render mode (`Tr`) and what was painted before each character, for the
hidden-text classification. Like pdf.js, each character is judged by what was
drawn earlier on its page, in stream order: white text is visible only after a
non-white filled shape or an image; invisible render-mode text (`Tr 3/7`) only
after an image. Text drawn before the shape or image stays hidden
(`tests/test_stream_order_parity.py`). Text drawn off the page is dropped with
no marker, as pdf.js leaves it out of the text content; text more than 5 points
outside the page box counts as hidden, as in TS. DOCX/text paths are direct
ports.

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

Parity (9c C, pass mark: exact match): `bun scripts/parity/parser.mjs` runs the
synthetic corpus of `scripts/parser-parity-corpus.mjs` through the TS extractor
and through this service in-process (FastAPI `TestClient`: no network, no
port), and prints counts per feature only. It exits 1 on any miss. Result at
the time of writing: **251/251 exact** (the 200 base documents plus 33
mixed-background and off-page PDFs and 18 Word hidden-run cases). Re-run it after any
change to the parser, the hidden-text rules or a live sync. The real-corpus
run (plan G) is still needed.

Request identity (9c B.6, plan §9 rule 3): every call but `GET /healthz` must
send `x-org-id` (a UUID) and `x-request-id` (1–128 of `A-Z a-z 0-9 . _ : -`),
or it gets a generic 400 `{ error: "bad request" }`. Both ids end every log
line written for the request. See `app/request_identity.py`; the header rules
come from `apps/web/src/lib/service-identity.contract.ts` (drift-checked).
