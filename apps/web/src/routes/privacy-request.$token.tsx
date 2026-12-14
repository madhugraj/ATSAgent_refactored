import { createFileRoute } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { CheckCircle2, Loader2, Lock } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";

/**
 * A candidate's one-time privacy link (docs/security/dpdp-rights-retention.md):
 * make one request, and change consent. Opened from the email /privacy/<org> sent.
 */
export const Route = createFileRoute("/privacy-request/$token")({
  head: () => ({
    meta: [{ title: "Your privacy request" }, { name: "robots", content: "noindex, nofollow" }],
  }),
  component: RequestPage,
});

type Consent = Record<string, { action: string; at: string } | null>;
type View = {
  firstName: string;
  orgName: string;
  consent: Consent;
  kinds: { kind: string; label: string }[];
  correctable: { key: string; label: string }[];
  requests: { reference: string; kind: string; status: string; dueAt: string }[];
};

const SELECT = "mt-1 h-9 w-full rounded-md border bg-background px-2 text-sm";
const PURPOSES: { key: string; label: string }[] = [
  { key: "talent_pool", label: "Keep my profile for other suitable roles (12 months)" },
  { key: "contact", label: "Email me about roles and updates" },
  { key: "ai_calls", label: "Let an AI assistant phone me for screening" },
];

function RequestPage() {
  const { token } = Route.useParams();
  const qc = useQueryClient();
  const view = useQuery({
    queryKey: ["privacy_request", token],
    queryFn: async (): Promise<View | { error: string }> => {
      const r = await fetch(`/api/public/privacy-request?t=${encodeURIComponent(token)}`);
      return (await r.json()) as View | { error: string };
    },
    retry: false,
  });
  const [kind, setKind] = useState("access");
  const [text, setText] = useState("");
  const [field, setField] = useState("fullName");
  const [value, setValue] = useState("");
  const [nominee, setNominee] = useState({ name: "", relation: "", email: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<{ reference: string; dueAt: string } | null>(null);

  const post = async (body: Record<string, unknown>) => {
    const r = await fetch("/api/public/privacy-request", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ t: token, ...body }),
    });
    return (await r.json()) as Record<string, unknown>;
  };

  if (view.isLoading)
    return (
      <main className="mx-auto max-w-xl p-6">
        <Loader2 className="h-5 w-5 animate-spin" />
      </main>
    );
  const v = view.data;
  if (!v || "error" in v)
    return (
      <main className="mx-auto max-w-xl space-y-2 p-6">
        <Lock className="h-6 w-6" />
        <h1 className="text-xl font-semibold">This link has closed</h1>
        <p className="text-sm text-muted-foreground">
          {v && "error" in v ? v.error : "Ask for a new one on the privacy page."}
        </p>
      </main>
    );

  if (done)
    return (
      <main className="mx-auto max-w-xl space-y-2 p-6">
        <CheckCircle2 className="h-7 w-7 text-green-600" />
        <h1 className="text-xl font-semibold">We received your request</h1>
        <p className="text-sm">
          Reference {done.reference}. {v.orgName} will answer by{" "}
          {new Date(done.dueAt).toLocaleDateString("en-GB", { dateStyle: "long" })}. We have sent
          you an email confirming it.
        </p>
      </main>
    );

  return (
    <main className="mx-auto max-w-xl space-y-8 p-6">
      <header className="space-y-1">
        <h1 className="text-2xl font-semibold">Hi {v.firstName}</h1>
        <p className="text-sm text-muted-foreground">
          Your personal data at {v.orgName}. This link works for one request.
        </p>
      </header>

      <section className="space-y-3">
        <h2 className="font-medium">Your choices</h2>
        {PURPOSES.map((p) => {
          const on = v.consent[p.key]?.action !== "withdrawn" && v.consent[p.key] != null;
          const contactDefault = p.key !== "talent_pool" && v.consent[p.key] == null;
          const checked = on || contactDefault;
          return (
            <label key={p.key} className="flex items-start gap-2 text-sm">
              <Checkbox
                checked={checked}
                onCheckedChange={async (c) => {
                  const res = await post({
                    action: "consent",
                    purpose: p.key,
                    choice: c ? "granted" : "withdrawn",
                  });
                  if (res["error"]) setError(String(res["error"]));
                  else await qc.invalidateQueries({ queryKey: ["privacy_request", token] });
                }}
              />
              <span>{p.label}</span>
            </label>
          );
        })}
      </section>

      <form
        className="space-y-3"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError(null);
          const details =
            kind === "correction"
              ? { field, value, text }
              : kind === "nomination"
                ? { nominee, text }
                : { text };
          const res = await post({ kind, details });
          setBusy(false);
          if (res["error"]) setError(String(res["error"]));
          else setDone(res as { reference: string; dueAt: string });
        }}
      >
        <h2 className="font-medium">Make a request</h2>
        <Label htmlFor="kind">What would you like?</Label>
        <select id="kind" className={SELECT} value={kind} onChange={(e) => setKind(e.target.value)}>
          {v.kinds.map((k) => (
            <option key={k.kind} value={k.kind}>
              {k.label}
            </option>
          ))}
        </select>
        {kind === "correction" ? (
          <div className="grid gap-2 sm:grid-cols-2">
            <div>
              <Label htmlFor="field">What is wrong</Label>
              <select
                id="field"
                className={SELECT}
                value={field}
                onChange={(e) => setField(e.target.value)}
              >
                {v.correctable.map((c) => (
                  <option key={c.key} value={c.key}>
                    {c.label}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <Label htmlFor="value">The correct value</Label>
              <Input id="value" value={value} onChange={(e) => setValue(e.target.value)} />
            </div>
          </div>
        ) : null}
        {kind === "nomination" ? (
          <div className="grid gap-2 sm:grid-cols-3">
            {(["name", "relation", "email"] as const).map((k) => (
              <div key={k}>
                <Label htmlFor={`n-${k}`}>
                  {k === "name" ? "Nominee's name" : k === "relation" ? "Relation" : "Their email"}
                </Label>
                <Input
                  id={`n-${k}`}
                  value={nominee[k]}
                  onChange={(e) => setNominee({ ...nominee, [k]: e.target.value })}
                />
              </div>
            ))}
          </div>
        ) : null}
        <Label htmlFor="text">
          {kind === "grievance" ? "What went wrong" : "Anything we should know (optional)"}
        </Label>
        <Textarea id="text" rows={4} value={text} onChange={(e) => setText(e.target.value)} />
        {error ? <p className="text-sm text-destructive">{error}</p> : null}
        <Button type="submit" disabled={busy}>
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : "Send request"}
        </Button>
      </form>

      {v.requests.length ? (
        <section className="space-y-2">
          <h2 className="font-medium">Your requests</h2>
          <ul className="space-y-1 text-sm">
            {v.requests.map((r) => (
              <li key={r.reference}>
                {r.reference} · {v.kinds.find((k) => k.kind === r.kind)?.label ?? r.kind} ·{" "}
                {r.status.replace("_", " ")} · due{" "}
                {new Date(r.dueAt).toLocaleDateString("en-GB", { dateStyle: "medium" })}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </main>
  );
}
