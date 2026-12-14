/**
 * /privacy/<org-slug> asks for a one-time request link
 * (docs/security/dpdp-rights-retention.md §2.2). Always answers the same, so
 * the page never reveals who is a candidate. Rate-limited with every
 * /api/public path (src/server.ts); the module also caps mails per person.
 */
import { createFileRoute } from "@tanstack/react-router";

async function post(request: Request) {
  const body = (await request.json().catch(() => null)) as {
    slug?: unknown;
    email?: unknown;
  } | null;
  const slug = typeof body?.slug === "string" ? body.slug.slice(0, 120) : "";
  const email = typeof body?.email === "string" ? body.email.slice(0, 254) : "";
  if (slug && email) {
    const { requestPrivacyLink } = await import("@/lib/privacy.server");
    await requestPrivacyLink({ slug, email }).catch(() => undefined);
  }
  return Response.json(
    {
      ok: true,
      message: "If we hold data for this email, a link is on its way. It expires in 24 hours.",
    },
    { headers: { "cache-control": "no-store" } },
  );
}

async function info(request: Request) {
  const slug = new URL(request.url).searchParams.get("slug")?.slice(0, 120) ?? "";
  const { privacyPageInfo } = await import("@/lib/privacy.server");
  const page = slug ? await privacyPageInfo(slug) : null;
  if (!page) return Response.json({ error: "not_found" }, { status: 404 });
  return Response.json(page, { headers: { "cache-control": "no-store" } });
}

export const Route = createFileRoute("/api/public/privacy-link")({
  server: {
    handlers: { GET: ({ request }) => info(request), POST: ({ request }) => post(request) },
  },
});
