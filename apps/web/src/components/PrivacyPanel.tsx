import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { useState } from "react";
import { toast } from "sonner";
import { AlertTriangle, Clock, ExternalLink, Loader2, PauseCircle } from "lucide-react";

import {
  actOnPrivacyRequest,
  changeRetention,
  getPrivacyOverview,
  getPrivacyRequest,
  savePrivacySettings,
} from "@/lib/privacy.functions";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";

/**
 * Organisation → Privacy (docs/security/dpdp-rights-retention.md): the
 * candidate request queue with its clocks, the privacy page settings, and
 * retention periods with the deletion preview and pause.
 */
type Overview = Awaited<ReturnType<typeof getPrivacyOverview>>;
const SELECT = "h-9 rounded-md border bg-background px-2 text-sm";
const fmt = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { dateStyle: "medium" });

export function PrivacyPanel({ isOwner }: { isOwner: boolean }) {
  const load = useServerFn(getPrivacyOverview);
  const q = useQuery({ queryKey: ["privacy_overview"], queryFn: () => load() });
  const [openId, setOpenId] = useState<string | null>(null);
  if (q.isLoading) return <Loader2 className="h-5 w-5 animate-spin" />;
  if (q.error) return <p className="text-sm text-muted-foreground">{(q.error as Error).message}</p>;
  const d = q.data!;
  return (
    <div className="space-y-6">
      <Requests d={d} openId={openId} setOpenId={setOpenId} />
      <Settings d={d} isOwner={isOwner} />
      <Retention d={d} isOwner={isOwner} />
    </div>
  );
}

function Requests({
  d,
  openId,
  setOpenId,
}: {
  d: Overview;
  openId: string | null;
  setOpenId: (id: string | null) => void;
}) {
  const label = (k: string) => d.kinds.find((x) => x.key === k)?.label ?? k;
  return (
    <section className="panel space-y-3 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-sm font-semibold">Candidate requests</h2>
        {d.clock.overdue ? <Badge variant="destructive">{d.clock.overdue} overdue</Badge> : null}
        {d.clock.dueSoon ? (
          <Badge variant="secondary">{d.clock.dueSoon} due this week</Badge>
        ) : null}
        {d.clock.unacknowledged ? (
          <Badge variant="destructive">{d.clock.unacknowledged} not acknowledged</Badge>
        ) : null}
        <a
          className="ml-auto inline-flex items-center gap-1 text-xs underline"
          href={d.settings.privacyUrl}
          target="_blank"
          rel="noreferrer"
        >
          Privacy page <ExternalLink className="h-3 w-3" />
        </a>
      </div>
      {d.requests.length === 0 ? (
        <p className="text-sm text-muted-foreground">No requests.</p>
      ) : (
        <table className="w-full text-sm">
          <thead className="text-left text-xs text-muted-foreground">
            <tr>
              <th className="py-1">Reference</th>
              <th>Request</th>
              <th>Candidate</th>
              <th>Received</th>
              <th>Due</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {d.requests.map((r) => (
              <tr
                key={r.id}
                className="cursor-pointer border-t hover:bg-muted/40"
                onClick={() => setOpenId(openId === r.id ? null : r.id)}
              >
                <td className="py-1.5 font-mono text-xs">{r.reference}</td>
                <td>{label(r.kind)}</td>
                <td>{r.candidateName ?? "Erased"}</td>
                <td>{fmt(r.receivedAt)}</td>
                <td className={r.overdue ? "font-medium text-destructive" : ""}>
                  {fmt(r.dueAt)}
                  {r.extended ? " (extended)" : ""}
                </td>
                <td>{r.status.replace("_", " ")}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {openId ? <RequestDetail id={openId} d={d} onDone={() => setOpenId(null)} /> : null}
    </section>
  );
}

function RequestDetail({ id, d, onDone }: { id: string; d: Overview; onDone: () => void }) {
  const qc = useQueryClient();
  const get = useServerFn(getPrivacyRequest);
  const act = useServerFn(actOnPrivacyRequest);
  const q = useQuery({
    queryKey: ["privacy_request_detail", id],
    queryFn: () => get({ data: { id } }),
  });
  const [text, setText] = useState("");
  const [kept, setKept] = useState("");
  const [value, setValue] = useState<string | null>(null);
  const [days, setDays] = useState(30);
  const [reason, setReason] = useState("");
  const [refusal, setRefusal] = useState("legal_duty");
  const [busy, setBusy] = useState(false);
  if (q.isLoading) return <Loader2 className="h-4 w-4 animate-spin" />;
  const r = q.data;
  if (!r) return null;
  const open = ["received", "verifying", "in_progress"].includes(r.status);
  const run = async (
    data: { action: string; id: string } & Record<string, unknown>,
    ok: string,
  ) => {
    setBusy(true);
    try {
      const res = await act({ data: data as never });
      if (!res.ok) toast.error(res.error);
      else {
        toast.success(ok);
        await qc.invalidateQueries({ queryKey: ["privacy_overview"] });
        await qc.invalidateQueries({ queryKey: ["privacy_request_detail", id] });
        if (data.action === "answer" || data.action === "refuse") onDone();
      }
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-3 rounded-md border p-3">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="font-mono text-xs">{r.reference}</span>
        <span className="font-medium">{d.kinds.find((k) => k.key === r.kind)?.label}</span>
        <span>· {r.candidate?.name ?? "Erased"}</span>
        <span className="ml-auto inline-flex items-center gap-1 text-xs">
          <Clock className="h-3 w-3" /> due {fmt(r.dueAt)}
        </span>
      </div>
      {!r.acknowledgedAt && open ? (
        <div className="flex items-center gap-2 text-sm text-destructive">
          <AlertTriangle className="h-4 w-4" /> Not acknowledged
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => run({ action: "acknowledge", id }, "Acknowledged")}
          >
            Send acknowledgement
          </Button>
        </div>
      ) : null}
      {r.details.text ? <p className="whitespace-pre-wrap text-sm">{r.details.text}</p> : null}
      {r.correction ? (
        <div className="grid gap-2 text-sm sm:grid-cols-3">
          <div>
            <Label>{r.correction.label} now</Label>
            <p>{r.correction.current || "—"}</p>
          </div>
          <div className="sm:col-span-2">
            <Label htmlFor="corr">Corrected</Label>
            <Input
              id="corr"
              value={value ?? r.correction.proposed}
              onChange={(e) => setValue(e.target.value)}
            />
          </div>
        </div>
      ) : null}
      {r.details.nominee ? (
        <p className="text-sm">
          Nominee: {r.details.nominee.name}
          {r.details.nominee.relation ? ` (${r.details.nominee.relation})` : ""}
          {r.details.nominee.email ? `, ${r.details.nominee.email}` : ""}
        </p>
      ) : null}
      {r.answer?.text || r.refusalReason ? (
        <p className="text-sm text-muted-foreground">
          {r.refusalReason ? `Refused: ${r.refusalReason.replace("_", " ")}. ` : ""}
          {r.answer?.text}
          {r.answer?.kept ? ` Kept: ${r.answer.kept}` : ""}
        </p>
      ) : null}
      {open ? (
        <>
          <Label htmlFor="reply">Reply to the candidate</Label>
          <Textarea id="reply" rows={3} value={text} onChange={(e) => setText(e.target.value)} />
          {r.kind === "erasure" || r.kind === "withdraw_consent" ? (
            <>
              <Label htmlFor="kept">Kept under a legal duty (what, which law, until when)</Label>
              <Input id="kept" value={kept} onChange={(e) => setKept(e.target.value)} />
            </>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              disabled={busy}
              onClick={() =>
                run(
                  {
                    action: "answer",
                    id,
                    text,
                    ...(kept ? { kept } : {}),
                    ...(value !== null ? { value } : {}),
                  },
                  "Answered",
                )
              }
            >
              {r.kind === "access"
                ? "Send their data"
                : r.kind === "erasure"
                  ? "Erase and reply"
                  : r.kind === "correction"
                    ? "Correct and reply"
                    : "Answer"}
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={busy || text.length < 10}
              onClick={() => run({ action: "proof", id, message: text }, "Asked for proof")}
            >
              Ask for proof
            </Button>
          </div>
          <div className="flex flex-wrap items-end gap-2">
            <div>
              <Label htmlFor="ext">Extend (days)</Label>
              <Input
                id="ext"
                type="number"
                min={1}
                max={30}
                className="w-24"
                value={days}
                onChange={(e) => setDays(Number(e.target.value))}
              />
            </div>
            <div className="flex-1">
              <Label htmlFor="why">Reason</Label>
              <Input id="why" value={reason} onChange={(e) => setReason(e.target.value)} />
            </div>
            <Button
              size="sm"
              variant="outline"
              disabled={busy || r.dueAt !== r.originalDueAt}
              onClick={() => run({ action: "extend", id, days, reason }, "Extended")}
            >
              Extend once
            </Button>
          </div>
          <div className="flex flex-wrap items-end gap-2">
            <select className={SELECT} value={refusal} onChange={(e) => setRefusal(e.target.value)}>
              {d.refusalReasons.map((x) => (
                <option key={x.key} value={x.key}>
                  {x.label}
                </option>
              ))}
            </select>
            <Button
              size="sm"
              variant="destructive"
              disabled={busy || text.length < 10}
              onClick={() => run({ action: "refuse", id, reason: refusal, note: text }, "Refused")}
            >
              Refuse
            </Button>
          </div>
        </>
      ) : null}
    </div>
  );
}

function Settings({ d, isOwner }: { d: Overview; isOwner: boolean }) {
  const qc = useQueryClient();
  const save = useServerFn(savePrivacySettings);
  const [days, setDays] = useState(d.settings.responseDays);
  const [gc, setGc] = useState({
    name: d.settings.grievanceContact?.name ?? "",
    email: d.settings.grievanceContact?.email ?? "",
    phone: d.settings.grievanceContact?.phone ?? "",
  });
  return (
    <section className="panel space-y-3 p-4">
      <h2 className="text-sm font-semibold">Privacy page</h2>
      {!d.settings.grievanceContact?.email ? (
        <p className="flex items-center gap-1 text-sm text-destructive">
          <AlertTriangle className="h-4 w-4" /> No grievance contact
        </p>
      ) : null}
      <div className="grid gap-2 sm:grid-cols-4">
        <div>
          <Label htmlFor="rd">Answer within (days)</Label>
          <Input
            id="rd"
            type="number"
            min={7}
            max={30}
            disabled={!isOwner}
            value={days}
            onChange={(e) => setDays(Number(e.target.value))}
          />
        </div>
        {(["name", "email", "phone"] as const).map((k) => (
          <div key={k}>
            <Label htmlFor={`gc-${k}`}>Grievance {k}</Label>
            <Input
              id={`gc-${k}`}
              disabled={!isOwner}
              value={gc[k]}
              onChange={(e) => setGc({ ...gc, [k]: e.target.value })}
            />
          </div>
        ))}
      </div>
      {isOwner ? (
        <Button
          size="sm"
          onClick={async () => {
            try {
              await save({
                data: {
                  responseDays: days,
                  grievanceContact: gc.email || gc.name || gc.phone ? gc : null,
                },
              });
              toast.success("Saved");
              await qc.invalidateQueries({ queryKey: ["privacy_overview"] });
            } catch (e) {
              toast.error((e as Error).message);
            }
          }}
        >
          Save
        </Button>
      ) : null}
    </section>
  );
}

function Retention({ d, isOwner }: { d: Overview; isOwner: boolean }) {
  const qc = useQueryClient();
  const change = useServerFn(changeRetention);
  const r = d.retention;
  const [pauseDays, setPauseDays] = useState(7);
  const [pauseReason, setPauseReason] = useState("");
  const run = async (data: { action: string } & Record<string, unknown>) => {
    const res = await change({ data: data as never });
    if (!res.ok) toast.error(res.error);
    else {
      toast.success("Saved");
      await qc.invalidateQueries({ queryKey: ["privacy_overview"] });
    }
  };
  const total = Object.values(r.preview).reduce((a, b) => a + b, 0);
  return (
    <section className="panel space-y-3 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-sm font-semibold">Retention and automatic deletion</h2>
        {r.previewEndsAt ? (
          <Badge variant="secondary">Preview until {fmt(r.previewEndsAt)}</Badge>
        ) : null}
        {r.pausedUntil ? (
          <Badge variant="destructive">
            <PauseCircle className="mr-1 h-3 w-3" /> Paused until {fmt(r.pausedUntil)}
          </Badge>
        ) : null}
      </div>
      <table className="w-full text-sm">
        <thead className="text-left text-xs text-muted-foreground">
          <tr>
            <th className="py-1">Data</th>
            <th>Days</th>
            <th>Allowed</th>
          </tr>
        </thead>
        <tbody>
          {r.classes.map((c) => (
            <tr key={c.dataClass} className="border-t">
              <td className="py-1.5">{c.label}</td>
              <td>
                <Input
                  type="number"
                  className="h-8 w-24"
                  disabled={!isOwner}
                  defaultValue={c.days}
                  min={c.floor}
                  max={c.ceiling}
                  onBlur={(e) => {
                    const v = Number(e.target.value);
                    if (v !== c.days) void run({ action: "days", dataClass: c.dataClass, days: v });
                  }}
                />
              </td>
              <td className="text-xs text-muted-foreground">
                {c.floor}–{c.ceiling}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="text-sm">
        <span className="font-medium">Next run would remove {total}</span>
        {total ? (
          <span className="text-muted-foreground">
            {" "}
            ·{" "}
            {Object.entries(r.preview)
              .filter(([, n]) => n)
              .map(([k, n]) => `${n} ${k.replace(/_/g, " ")}`)
              .join(" · ")}
          </span>
        ) : null}
      </div>
      {isOwner ? (
        r.pausedUntil ? (
          <Button size="sm" variant="outline" onClick={() => run({ action: "resume" })}>
            Resume deletion
          </Button>
        ) : (
          <div className="flex flex-wrap items-end gap-2">
            <div>
              <Label htmlFor="pd">Pause (days)</Label>
              <Input
                id="pd"
                type="number"
                min={1}
                max={30}
                className="w-24"
                value={pauseDays}
                onChange={(e) => setPauseDays(Number(e.target.value))}
              />
            </div>
            <div className="flex-1">
              <Label htmlFor="pr">Reason</Label>
              <Input id="pr" value={pauseReason} onChange={(e) => setPauseReason(e.target.value)} />
            </div>
            <Button
              size="sm"
              variant="outline"
              disabled={pauseReason.length < 10}
              onClick={() => run({ action: "pause", days: pauseDays, reason: pauseReason })}
            >
              Pause
            </Button>
          </div>
        )
      ) : null}
      {r.lastRuns.length ? (
        <ul className="text-xs text-muted-foreground">
          {r.lastRuns.map((x) => (
            <li key={x.ranAt}>
              {fmt(x.ranAt)} · {x.dryRun ? "preview" : "deleted"} ·{" "}
              {Object.values(x.counts).reduce((a, b) => a + b, 0)} items
              {x.errors.length ? ` · ${x.errors.length} errors` : ""}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
