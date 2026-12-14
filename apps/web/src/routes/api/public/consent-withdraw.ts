/**
 * One-click consent withdrawal from every candidate email footer
 * (docs/security/dpdp-rights-retention.md §2.8). GET shows a confirm button —
 * mail scanners prefetch links, so a GET never changes anything; POST
 * withdraws. Contact and AI calls stop at once; the organisation completes
 * the rest within its deadline. The signed token is the only key.
 */
import { createFileRoute } from "@tanstack/react-router";

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function page(title: string, body: string, status = 200) {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)}</title>
<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1.25rem;color:#1f2937;line-height:1.5}button{background:#4f46e5;color:#fff;border:0;border-radius:6px;padding:.6rem 1.1rem;font-size:1rem;cursor:pointer}a{color:#4f46e5}</style></head><body><h1 style="font-size:1.35rem">${esc(title)}</h1>${body}</body></html>`,
    {
      status,
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
    },
  );
}

const invalid = () =>
  page(
    "This link is not valid",
    "<p>The link may be incomplete. Open the privacy page linked in the email to withdraw your consent there.</p>",
    400,
  );

async function show(request: Request) {
  const token = new URL(request.url).searchParams.get("t") ?? "";
  const { withdrawTarget } = await import("@/lib/privacy.server");
  const c = await withdrawTarget(token).catch(() => null);
  if (!c) return invalid();
  return page(
    "Withdraw your consent",
    `<p>${esc(c.orgName)} will stop contacting you, stop AI phone calls, and remove you from its talent pool. It will then delete your personal data within 30 days, or tell you what a law requires it to keep and why. This takes effect within 72 hours.</p>
<form method="post"><input type="hidden" name="t" value="${esc(token)}"><button type="submit">Withdraw my consent</button></form>`,
  );
}

async function withdraw(request: Request) {
  const form = await request.formData().catch(() => null);
  const token = String(form?.get("t") ?? "");
  const { withdrawTarget, applyWithdrawal } = await import("@/lib/privacy.server");
  const c = await withdrawTarget(token).catch(() => null);
  if (!c?.orgId) return invalid();
  await applyWithdrawal(c.orgId, c.id, "email_link");
  return page(
    "Your consent is withdrawn",
    `<p>${esc(c.orgName)} has stopped contacting you and will complete your request within 30 days. You will get an email confirming it.</p>`,
  );
}

export const Route = createFileRoute("/api/public/consent-withdraw")({
  server: {
    handlers: { GET: ({ request }) => show(request), POST: ({ request }) => withdraw(request) },
  },
});
