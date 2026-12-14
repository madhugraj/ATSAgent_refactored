/** CV/document attachment detection and text extraction shared by the careers inbox, Capture and onboarding. */

/**
 * What a caller of attachmentText may say about the parse. `orgId` is the org
 * the document belongs to, when the caller holds it: the hooks below pass it
 * on so the parser service call carries that org (9c B.6) even where no
 * tenant scope is ambient (an inbound mail, a background job). Optional —
 * without it the hooks use the org in scope, as before.
 */
export type AttachmentTextOptions = { orgId?: string | null };

/**
 * The 9b parser shadow (ruling 31 pattern): the app registers its comparator
 * (apps/web/src/std-ports.server.ts, imported by boot.ts and the voice
 * worker). Unregistered means no shadow comparison, as an unset
 * PARSER_SHADOW_URL does; the served text never depends on it.
 */
export type ParseShadowHook = (
  filename: string,
  bytes: Uint8Array,
  text: string,
  options?: AttachmentTextOptions,
) => Promise<void>;
let parseShadowImpl: ParseShadowHook | null = null;
export function registerParseShadowHook(hook: ParseShadowHook | null): void {
  parseShadowImpl = hook;
}
export function parseShadowHook(): ParseShadowHook | null {
  return parseShadowImpl;
}

/**
 * Phase 9c "on" mode, the same ruling 31 pattern: the app registers a serve
 * hook that returns null (synchronously, no call made) unless the parser
 * service is switched on, and otherwise a promise of the text to serve — the
 * service's, or the TypeScript text on any failure (the hook falls back
 * itself and never rejects; a rejection is still caught here). Unregistered
 * or null means the 9b behaviour above, unchanged.
 */
export type ParseServeHook = (
  filename: string,
  bytes: Uint8Array,
  text: string,
  options?: AttachmentTextOptions,
) => Promise<string> | null;
let parseServeImpl: ParseServeHook | null = null;
export function registerParseServeHook(hook: ParseServeHook | null): void {
  parseServeImpl = hook;
}
export function parseServeHook(): ParseServeHook | null {
  return parseServeImpl;
}

const CV_EXT = /\.(pdf|docx|txt|rtf)$/i;

export function looksLikeCv(filename: string): boolean {
  return CV_EXT.test(filename);
}

/**
 * Server-side CV / document text extraction.
 *
 * With PARSER_URL set (production), the bytes are parsed by the sandboxed
 * parser service (src/server/parser/worker.ts): a separate Cloud Run service
 * with no network egress, callable only by this app's service account
 * (docs/guardrails.md P2-1). If it cannot be reached the document yields no
 * text — parsing never falls back into this process, so a crafted file cannot
 * reach the app by crashing the sandbox. Without PARSER_URL (local
 * development) the same code runs in-process.
 *
 * `options.orgId` (see AttachmentTextOptions) only reaches the app's parser
 * service hooks; the extraction itself does not use it.
 */
export async function attachmentText(
  filename: string,
  bytes: Uint8Array,
  options: AttachmentTextOptions = {},
): Promise<string> {
  if (bytes.byteLength > 15_000_000) return "";
  const url = process.env["PARSER_URL"];
  if (!url) return storableText(await extractTextLocal(filename, bytes));
  const { parseRemote } = await import("./parser/client");
  const text = await parseRemote(url, filename, bytes);
  // Phase 9c "on": the service's text is served, the TS text above is the
  // fallback. Null when the service is not on — then the shadow below runs.
  const serve = parseServeImpl?.(filename, bytes, text, options) ?? null;
  if (serve) return storableText(await serve.catch(() => text));
  // Phase 9b shadow (refactor plan): the Python parser service sees the same
  // payload; the TS result stays the served one and the diff is only logged.
  // Fire-and-forget — it must never delay or fail the live path. The
  // comparator is app-side 9b scaffolding, registered as a hook (ruling 31).
  const shadow = parseShadowImpl;
  if (shadow) void shadow(filename, bytes, text, options).catch(() => {});
  return storableText(text);
}

/**
 * Text Postgres can store: PDFs (often non-Latin scripts with broken font maps)
 * yield NUL and other control characters — a NUL makes any text or JSON column
 * refuse the row. Tabs and line breaks are kept.
 */
export function storableText(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, " ");
}

/**
 * The extraction itself (worker-safe: no pdf.js worker, no mammoth). Runs in
 * the parser sandbox in production. Hidden text (white on white, tiny,
 * invisible, hidden Word runs) is removed and replaced by one marker line —
 * see src/lib/document-hidden-text.ts.
 */
export async function extractTextLocal(filename: string, bytes: Uint8Array): Promise<string> {
  const name = filename.toLowerCase();
  const MAX_INPUT_BYTES = 15_000_000;
  if (bytes.byteLength > MAX_INPUT_BYTES) return "";
  const { pdfVisibleText, stripHiddenDocxRuns, withHiddenMarker } =
    await import("@ats/security/shared");

  if (name.endsWith(".pdf")) {
    // pdfjs-dist legacy build, no worker: unpdf's bundled mega-module blows the
    // build's TypeScript AST walker (stack overflow) when it enters the graph.
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    // pdf.js transfers (detaches) the buffer it is given — hand it a copy so the
    // caller keeps usable bytes for the resume vault and size reporting.
    const doc = await pdfjs.getDocument({
      data: new Uint8Array(bytes),
      useSystemFonts: false,
    }).promise;
    // Page cap: a multi-thousand-page PDF must not eat the worker.
    if (doc.numPages > 30) return "";
    const { text, hidden } = await pdfVisibleText(doc, pdfjs.OPS as Record<string, number>);
    return withHiddenMarker(text.replace(/\s+/g, " ").trim(), hidden);
  }

  if (name.endsWith(".docx")) {
    const { unzipSync, strFromU8 } = await import("fflate");
    const files = unzipSync(bytes);
    const xml = files["word/document.xml"];
    if (!xml) return "";
    // Cap the decompressed XML we are willing to decode — a docx bomb inflates
    // word/document.xml far beyond anything a real CV contains.
    if (xml.byteLength > 20_000_000) return "";
    const { xml: visibleXml, hidden } = stripHiddenDocxRuns(strFromU8(xml));
    const text = visibleXml
      .replace(/<\/w:p>/g, "\n")
      .replace(/<[^>]+>/g, " ")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/[ \t]+/g, " ")
      .trim();
    return withHiddenMarker(text, hidden);
  }

  return new TextDecoder().decode(bytes).trim();
}
