/**
 * Download an access-request export once (docs/security/dpdp-rights-retention.md
 * §2.4). The link is single-use and expires in 7 days; the file is deleted
 * after the download.
 */
import { createFileRoute } from "@tanstack/react-router";

async function download(request: Request) {
  const t = new URL(request.url).searchParams.get("t") ?? "";
  const { downloadExport, PrivacyError } = await import("@/lib/privacy.server");
  try {
    const { bytes, fileName } = await downloadExport(t);
    return new Response(Buffer.from(bytes), {
      headers: {
        "content-type": "application/zip",
        "content-disposition": `attachment; filename="${fileName}"`,
        "cache-control": "no-store",
      },
    });
  } catch (e) {
    const msg = e instanceof PrivacyError ? e.message : "This download has closed.";
    return new Response(msg, { status: 410, headers: { "content-type": "text/plain" } });
  }
}

export const Route = createFileRoute("/api/public/privacy-export")({
  server: { handlers: { GET: ({ request }) => download(request) } },
});
