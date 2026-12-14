import { createFileRoute } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Loader2, ShieldCheck } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

/**
 * An organisation's privacy page for candidates
 * (docs/security/dpdp-rights-retention.md §2.2): who is responsible for their
 * data, what they can ask, and a one-time link by email.
 */
export const Route = createFileRoute("/privacy_/$slug")({
  head: () => ({
    meta: [{ title: "Your personal data" }, { name: "robots", content: "noindex, nofollow" }],
  }),
  component: PrivacyPage,
});

type Info = {
  orgName: string;
  responseDays: number;
  grievanceContact: { name?: string; email?: string; phone?: string } | null;
  kinds: string[];
};

function PrivacyPage() {
  const { slug } = Route.useParams();
  const info = useQuery({
    queryKey: ["privacy_page", slug],
    queryFn: async (): Promise<Info | null> => {
      const r = await fetch(`/api/public/privacy-link?slug=${encodeURIComponent(slug)}`);
      return r.ok ? ((await r.json()) as Info) : null;
    },
  });
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState<string | null>(null);

  if (info.isLoading)
    return (
      <main className="mx-auto max-w-xl p-6">
        <Loader2 className="h-5 w-5 animate-spin" />
      </main>
    );
  if (!info.data)
    return (
      <main className="mx-auto max-w-xl p-6">
        <h1 className="text-xl font-semibold">Page not found</h1>
      </main>
    );
  const d = info.data;
  const gc = d.grievanceContact;
  return (
    <main className="mx-auto max-w-xl space-y-6 p-6">
      <header className="space-y-2">
        <ShieldCheck className="h-7 w-7 text-primary" />
        <h1 className="text-2xl font-semibold">Your personal data at {d.orgName}</h1>
        <p className="text-sm text-muted-foreground">
          {d.orgName} is responsible for the personal data it holds about you as a candidate. You
          can ask to:
        </p>
        <ul className="list-disc pl-5 text-sm">
          {d.kinds.map((k) => (
            <li key={k}>{k}</li>
          ))}
        </ul>
        <p className="text-sm text-muted-foreground">
          We acknowledge every request within 72 hours and answer within {d.responseDays} days.
        </p>
      </header>

      {sent ? (
        <p className="rounded-md border bg-muted/40 p-4 text-sm">{sent}</p>
      ) : (
        <form
          className="space-y-3"
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy(true);
            try {
              const r = await fetch("/api/public/privacy-link", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ slug, email }),
              });
              const body = (await r.json().catch(() => ({}))) as { message?: string };
              setSent(body.message ?? "If we hold data for this email, a link is on its way.");
            } finally {
              setBusy(false);
            }
          }}
        >
          <Label htmlFor="privacy-email">The email {d.orgName} knows you by</Label>
          <Input
            id="privacy-email"
            type="email"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
          <Button type="submit" disabled={busy || !email}>
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : "Email me a private link"}
          </Button>
        </form>
      )}

      {gc?.email ? (
        <p className="text-sm text-muted-foreground">
          Complaints: {gc.name ? `${gc.name}, ` : ""}
          <a className="underline" href={`mailto:${gc.email}`}>
            {gc.email}
          </a>
          {gc.phone ? `, ${gc.phone}` : ""}. You may also complain to your data protection
          authority.
        </p>
      ) : null}
    </main>
  );
}
