/**
 * A candidate's one-time privacy link (docs/security/dpdp-rights-retention.md):
 * GET returns what the page shows; POST files a request or changes a consent.
 * The token is the only key; it is hashed at rest and closes after one request.
 */
import { createFileRoute } from "@tanstack/react-router";

const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "cache-control": "no-store" } });

async function view(request: Request) {
  const t = new URL(request.url).searchParams.get("t") ?? "";
  const { linkView, PrivacyError } = await import("@/lib/privacy.server");
  try {
    return json(await linkView(t));
  } catch (e) {
    return json({ error: e instanceof PrivacyError ? e.message : "Something went wrong." }, 400);
  }
}

async function act(request: Request) {
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const t = typeof body?.["t"] === "string" ? body["t"] : "";
  const { submitFromLink, consentFromLink, PrivacyError } = await import("@/lib/privacy.server");
  try {
    if (body?.["action"] === "consent") {
      const purpose = String(body["purpose"] ?? "") as never;
      const choice = body["choice"] === "granted" ? "granted" : "withdrawn";
      return json({ consent: await consentFromLink({ token: t, purpose, action: choice }) });
    }
    const kind = String(body?.["kind"] ?? "") as never;
    const details = (body?.["details"] ?? {}) as never;
    return json(await submitFromLink({ token: t, kind, details }));
  } catch (e) {
    return json({ error: e instanceof PrivacyError ? e.message : "Something went wrong." }, 400);
  }
}

export const Route = createFileRoute("/api/public/privacy-request")({
  server: {
    handlers: { GET: ({ request }) => view(request), POST: ({ request }) => act(request) },
  },
});
