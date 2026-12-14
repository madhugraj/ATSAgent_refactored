import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { useState } from "react";
import { toast } from "sonner";
import { Lock } from "lucide-react";

import { getLegalHold, logPrivacyRequest, setCandidateLegalHold } from "@/lib/privacy.functions";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

/**
 * A candidate's privacy controls (docs/security/dpdp-rights-retention.md):
 * log a request that arrived by mail or phone, and place or release a legal
 * hold (at most 12 months, with a reason). HR head or owner.
 */
const KINDS = [
  ["access", "See their data"],
  ["correction", "Correct their data"],
  ["erasure", "Delete their data"],
  ["grievance", "Complaint"],
  ["nomination", "Name a nominee"],
  ["withdraw_consent", "Withdraw consent"],
] as const;
const SELECT = "h-9 rounded-md border bg-background px-2 text-sm";

export function CandidatePrivacyCard({ candidateId }: { candidateId: string }) {
  const qc = useQueryClient();
  const getHold = useServerFn(getLegalHold);
  const setHold = useServerFn(setCandidateLegalHold);
  const logReq = useServerFn(logPrivacyRequest);
  const hold = useQuery({
    queryKey: ["legal_hold", candidateId],
    queryFn: () => getHold({ data: { candidateId } }),
  });
  const [kind, setKind] = useState<string>("access");
  const [text, setText] = useState("");
  const [until, setUntil] = useState("");
  const [reason, setReason] = useState("");
  const maxDate = new Date(Date.now() + 365 * 86_400_000).toISOString().slice(0, 10);

  return (
    <section className="panel space-y-3 p-5">
      <h2 className="font-semibold">Privacy</h2>
      <div className="flex flex-wrap items-end gap-2">
        <select className={SELECT} value={kind} onChange={(e) => setKind(e.target.value)}>
          {KINDS.map(([k, l]) => (
            <option key={k} value={k}>
              {l}
            </option>
          ))}
        </select>
        <Input
          className="flex-1"
          placeholder="What they asked"
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        <Button
          size="sm"
          variant="outline"
          onClick={async () => {
            const r = await logReq({ data: { candidateId, kind: kind as never, text } });
            if (!r.ok) toast.error(r.error);
            else {
              toast.success(`Logged ${r.reference}`);
              setText("");
            }
          }}
        >
          Log request
        </Button>
      </div>
      {hold.data?.until ? (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <Lock className="h-4 w-4" /> Legal hold until{" "}
          {new Date(hold.data.until).toLocaleDateString("en-GB", { dateStyle: "medium" })}
          {hold.data.reason ? ` · ${hold.data.reason}` : ""}
          <Button
            size="sm"
            variant="ghost"
            onClick={async () => {
              const r = await setHold({ data: { candidateId, until: null, reason: "" } });
              if (!r.ok) toast.error(r.error);
              await qc.invalidateQueries({ queryKey: ["legal_hold", candidateId] });
            }}
          >
            Release
          </Button>
        </div>
      ) : null}
      <div className="flex flex-wrap items-end gap-2">
        <div>
          <Label htmlFor="hold-until">Legal hold until</Label>
          <Input
            id="hold-until"
            type="date"
            max={maxDate}
            value={until}
            onChange={(e) => setUntil(e.target.value)}
          />
        </div>
        <div className="flex-1">
          <Label htmlFor="hold-reason">Reason</Label>
          <Input id="hold-reason" value={reason} onChange={(e) => setReason(e.target.value)} />
        </div>
        <Button
          size="sm"
          variant="outline"
          disabled={!until || reason.length < 10}
          onClick={async () => {
            const r = await setHold({
              data: { candidateId, until: new Date(`${until}T23:59:59Z`).toISOString(), reason },
            });
            if (!r.ok) toast.error(r.error);
            else toast.success("Legal hold set");
            await qc.invalidateQueries({ queryKey: ["legal_hold", candidateId] });
          }}
        >
          {hold.data?.until ? "Renew hold" : "Place hold"}
        </Button>
      </div>
    </section>
  );
}
