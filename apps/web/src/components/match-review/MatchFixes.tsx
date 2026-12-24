/**
 * Matching quality, phase 4 (docs/match-evaluation-plan.md §9–§10): the
 * fixes the reviews suggest, and the review batches an HR head, CBO or owner
 * checks before any answer is copied to training data.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { useState } from "react";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useOrg } from "@/hooks/useOrg";
import { CADENCES, type CheckCadence } from "@/lib/match-fixes";
import {
  checkReviewsNow,
  decideMatchFix,
  decideReviewBatch,
  excludeBatchAnswers,
  listMatchFixes,
  listReviewBatches,
  matchEvalHealth,
  matchQualityTrend,
  resolveBatchContradiction,
  reviewBatchDetail,
  setReviewCadence,
} from "@/lib/match-eval.functions";

const KIND: Record<string, string> = {
  glossary_term: "Glossary",
  requirement_rule: "Requirement",
  weight_change: "Weights",
  parse_issue: "CV reading",
};

const ACCEPT_SAYS: Record<string, string> = {
  glossary_term: "Accepting adds the term to your glossary, approved.",
  requirement_rule:
    "Accepting makes the ranking hold this rule for the requirement and re-ranks the role (counted in AI usage).",
  weight_change:
    "Accepting changes the role's weights through its own audited path, after the fairness check runs again on today's candidates.",
  parse_issue:
    "Accepting marks this field as less sure on results for roles that use it, except candidates a reviewer has already confirmed or corrected, and for years of experience or location writes each reviewer's correction to the candidate where the record still shows what they saw (each change audited).",
};

type Fairness = {
  passed: boolean;
  candidates: number;
  topN: number;
  moved: number;
  problems: string[];
};

function WeightChange({ detail }: { detail: Record<string, unknown> }) {
  const cur = detail["current"] as Record<string, number> | undefined;
  const next = detail["proposed"] as Record<string, number> | undefined;
  const f = detail["fairness"] as Fairness | undefined;
  if (!cur || !next) return null;
  return (
    <div className="space-y-1 text-xs text-muted-foreground">
      <p>
        {Object.keys(next)
          .filter((k) => next[k] !== cur[k])
          .map((k) => `${k} ${cur[k]} → ${next[k]}`)
          .join(" · ")}
      </p>
      {f ? (
        <p>
          Fairness check on {f.candidates} scored candidates (top {f.topN}, {f.moved} would change):{" "}
          {f.passed
            ? "no group by intake source, CV language, country or experience band falls below four-fifths or loses more than a fifth of its selections."
            : "it does not pass, so the change stays locked."}
        </p>
      ) : null}
    </div>
  );
}

const errorText = (e: unknown, fallback: string) => (e instanceof Error ? e.message : fallback);

export function useIsMatchDecider(): boolean {
  const { roles, isOwner } = useOrg();
  return isOwner || roles.some((r) => r === "hr_head" || r === "president_cbo");
}

export function MatchFixes() {
  const load = useServerFn(listMatchFixes);
  const decide = useServerFn(decideMatchFix);
  const qc = useQueryClient();
  const canDecide = useIsMatchDecider();
  const q = useQuery({ queryKey: ["match_fixes"], queryFn: () => load() });
  const m = useMutation({
    mutationFn: (v: { id: string; decision: "accept" | "dismiss" }) => decide({ data: v }),
    onSuccess: (_r, v) => {
      void qc.invalidateQueries({ queryKey: ["match_fixes"] });
      toast.success(v.decision === "accept" ? "Accepted." : "Dismissed.");
    },
    onError: (e) => toast.error(errorText(e, "Could not record that.")),
  });
  const open = (q.data ?? []).filter((p) => p.status === "open" || p.status === "locked");
  const decided = (q.data ?? []).filter((p) => p.status === "accepted" || p.status === "dismissed");
  return (
    <section className="space-y-3">
      <h2 className="text-sm font-semibold">Fixes the reviews suggest</h2>
      {open.length ? (
        <ul className="panel divide-y">
          {open.map((p) => (
            <li key={p.id} className="flex flex-wrap items-start gap-3 p-4">
              <div className="min-w-[14rem] flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant="outline">{KIND[p.kind] ?? p.kind}</Badge>
                  <span className="text-sm font-medium">{p.title}</span>
                </div>
                <p className="text-xs text-muted-foreground">
                  {Object.entries(p.evidence)
                    .map(([k, v]) => `${k}: ${k === "agreement" ? `${Math.round(v * 100)}%` : v}`)
                    .join(" · ")}
                  {p.status === "locked"
                    ? ` · Locked: ${String(p.detail["lockedBecause"] ?? "")}`
                    : ""}
                </p>
                {p.kind === "weight_change" ? <WeightChange detail={p.detail} /> : null}
                {p.status === "open" && ACCEPT_SAYS[p.kind] ? (
                  <p className="text-xs text-muted-foreground">{ACCEPT_SAYS[p.kind]}</p>
                ) : null}
              </div>
              {canDecide ? (
                <div className="flex gap-1.5">
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={m.isPending || p.status === "locked"}
                    onClick={() => m.mutate({ id: p.id, decision: "accept" })}
                  >
                    Accept
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={m.isPending}
                    onClick={() => m.mutate({ id: p.id, decision: "dismiss" })}
                  >
                    Dismiss
                  </Button>
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-muted-foreground">
          {q.isLoading
            ? "Loading…"
            : "Nothing yet. Proposals appear once several reviews point the same way; they are refreshed every night."}
        </p>
      )}
      {decided.length ? (
        <p className="text-xs text-muted-foreground">
          Decided: {decided.filter((d) => d.status === "accepted").length} accepted,{" "}
          {decided.filter((d) => d.status === "dismissed").length} dismissed.
        </p>
      ) : null}
    </section>
  );
}

export function ReviewBatches() {
  const load = useServerFn(listReviewBatches);
  const checkNow = useServerFn(checkReviewsNow);
  const setCadence = useServerFn(setReviewCadence);
  const qc = useQueryClient();
  const { isOwner } = useOrg();
  const q = useQuery({ queryKey: ["match_review_batches"], queryFn: () => load() });
  const [open, setOpen] = useState<string | null>(null);
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["match_review_batches"] });
    void qc.invalidateQueries({ queryKey: ["match_fixes"] });
  };
  const check = useMutation({
    mutationFn: () => checkNow(),
    onSuccess: (r) => {
      refresh();
      toast.success(r.batch ? "A new batch is ready to check." : "No new answers to check.");
    },
    onError: (e) => toast.error(errorText(e, "Could not check now.")),
  });
  const cadence = useMutation({
    mutationFn: (c: CheckCadence) => setCadence({ data: { cadence: c } }),
    onSuccess: () => {
      refresh();
      toast.success("Check cadence saved.");
    },
    onError: (e) => toast.error(errorText(e, "Could not save.")),
  });
  const d = q.data;
  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="text-sm font-semibold">Review checks before training</h2>
        <span className="text-xs text-muted-foreground">
          {d
            ? `${d.waiting} answers waiting · training data ${d.trainingOn ? "on" : "off — approved batches are used in the product only"}`
            : ""}
        </span>
        <div className="ml-auto flex items-center gap-2">
          {isOwner && d ? (
            <Select
              value={d.cadence}
              onValueChange={(v) => cadence.mutate(v as CheckCadence)}
              disabled={cadence.isPending}
            >
              <SelectTrigger className="h-8 w-60" aria-label="How often answers are checked">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {CADENCES.map((c) => (
                  <SelectItem key={c.value} value={c.value}>
                    {c.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : d ? (
            <span className="text-xs text-muted-foreground">
              Checked: {CADENCES.find((c) => c.value === d.cadence)?.label}
            </span>
          ) : null}
          <Button
            size="sm"
            variant="outline"
            disabled={check.isPending}
            onClick={() => check.mutate()}
          >
            Check now
          </Button>
        </div>
      </div>
      {d?.batches.length ? (
        <ul className="panel divide-y">
          {d.batches.map((b) => (
            <li key={b.id} className="space-y-3 p-4">
              <div className="flex flex-wrap items-center gap-3">
                <Badge variant={b.status === "ready" ? "default" : "outline"}>
                  {b.status === "ready"
                    ? "Waiting for you"
                    : b.status === "approved"
                      ? "Approved"
                      : "Rejected"}
                </Badge>
                <span className="text-sm">
                  {b.answers} {b.answers === 1 ? "answer" : "answers"} · {b.stats.reviewers}{" "}
                  {b.stats.reviewers === 1 ? "reviewer" : "reviewers"} ·{" "}
                  {new Date(b.periodEnd).toLocaleDateString()}
                </span>
                <span className="text-xs text-muted-foreground">
                  {b.stats.notCounted} not counted · {Math.round(b.stats.lowEffortShare * 100)}%
                  rushed · {b.stats.outliers.length} unusual reviewers ·{" "}
                  {b.stats.contradictions ?? 0} contradicting the cited CV line ·{" "}
                  {b.stats.flagged.length} flagged
                  {b.status === "approved" ? ` · ${b.released} copied to training` : ""}
                </span>
                <Button
                  size="sm"
                  variant="ghost"
                  className="ml-auto"
                  onClick={() => setOpen(open === b.id ? null : b.id)}
                  aria-expanded={open === b.id}
                >
                  {open === b.id ? "Close" : b.status === "ready" ? "Check" : "View"}
                </Button>
              </div>
              {open === b.id ? <BatchDetail id={b.id} onDone={refresh} /> : null}
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-muted-foreground">
          {q.isLoading ? "Loading…" : "No batches yet. Answers are gathered on the cadence above."}
        </p>
      )}
    </section>
  );
}

function BatchDetail({ id, onDone }: { id: string; onDone: () => void }) {
  const load = useServerFn(reviewBatchDetail);
  const exclude = useServerFn(excludeBatchAnswers);
  const decide = useServerFn(decideReviewBatch);
  const resolve = useServerFn(resolveBatchContradiction);
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ["match_review_batch", id],
    queryFn: () => load({ data: { id } }),
  });
  const ex = useMutation({
    mutationFn: (v: { ids: string[]; excluded: boolean }) =>
      exclude({ data: { id, answerIds: v.ids, excluded: v.excluded } }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["match_review_batch", id] }),
    onError: (e) => toast.error(errorText(e, "Could not change that.")),
  });
  const rc = useMutation({
    mutationFn: (v: { answerId: string; uphold: boolean }) =>
      resolve({ data: { id, answerId: v.answerId, uphold: v.uphold } }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["match_review_batch", id] }),
    onError: (e) => toast.error(errorText(e, "Could not record that.")),
  });
  const dm = useMutation({
    mutationFn: (decision: "approve" | "reject") => decide({ data: { id, decision } }),
    onSuccess: (r, decision) => {
      onDone();
      void qc.invalidateQueries({ queryKey: ["match_review_batch", id] });
      toast.success(
        decision === "reject"
          ? "Rejected: nothing goes to training."
          : r.trainingConsent
            ? `Approved: ${r.released} answers copied to training data.`
            : "Approved for use in the product. Training data is off, so nothing was copied.",
      );
    },
    onError: (e) => toast.error(errorText(e, "Could not record the decision.")),
  });
  const d = q.data;
  if (!d) return <p className="text-xs text-muted-foreground">Loading…</p>;
  const ready = d.status === "ready";
  const rows = (title: string, list: typeof d.flagged, hint: string) => (
    <div className="space-y-1">
      <h3 className="text-xs font-semibold">{title}</h3>
      <p className="text-xs text-muted-foreground">{hint}</p>
      {list.length ? (
        <ul className="divide-y rounded-md border border-border">
          {list.map((a) => (
            <li key={a.id} className="flex items-start gap-2 p-2 text-sm">
              <Checkbox
                id={`keep-${a.id}`}
                checked={!a.excluded}
                disabled={!ready || ex.isPending}
                onCheckedChange={(v) => ex.mutate({ ids: [a.id], excluded: v !== true })}
                aria-label={`Keep this answer for training`}
              />
              <label htmlFor={`keep-${a.id}`} className="flex-1">
                {a.question}{" "}
                <span className="text-muted-foreground">
                  — AI said “{a.aiSaid ?? "—"}”, reviewer said “{a.answer}” · {a.reviewer}
                  {a.weight < 1 ? ` · counts ${a.weight === 0 ? "for nothing" : "half"}` : ""}
                  {a.outlier ? " · unusual reviewer" : ""}
                  {a.contradicts
                    ? " · says missing although the AI cited this candidate's CV line"
                    : ""}
                </span>
              </label>
              {a.contradicts && ready ? (
                <span className="flex gap-1">
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={rc.isPending}
                    onClick={() => rc.mutate({ answerId: a.id, uphold: true })}
                  >
                    Uphold
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={rc.isPending}
                    onClick={() => rc.mutate({ answerId: a.id, uphold: false })}
                  >
                    Leave out
                  </Button>
                </span>
              ) : null}
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-xs text-muted-foreground">None.</p>
      )}
    </div>
  );
  return (
    <div className="space-y-4 rounded-md bg-muted/30 p-3">
      <p className="text-xs text-muted-foreground">
        Reviewers disagreed with the AI on {Math.round(d.stats.disputeRate * 100)}% of counted
        answers. Two reviewers on the same question: {d.stats.overlap.pairs} pairs,{" "}
        {d.stats.overlap.agreed} agreed.
        {d.stats.outliers.length
          ? ` Unusual: ${d.stats.outliers
              .map(
                (o) =>
                  `${o.reviewer} disagrees ${Math.round(o.disputeRate * 100)}% vs ${Math.round(o.othersRate * 100)}% for others`,
              )
              .join("; ")}.`
          : ""}
      </p>
      {rows(
        "Flagged",
        d.flagged,
        "Rushed answers, answers from unusual reviewers, and answers that contradict the CV line the AI cited. Untick what should not be used.",
      )}
      {rows("A random sample to spot-read", d.sample, "Ten other answers from this batch.")}
      {ready ? (
        <div className="flex gap-2">
          <Button size="sm" disabled={dm.isPending} onClick={() => dm.mutate("approve")}>
            Approve batch
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={dm.isPending}
            onClick={() => dm.mutate("reject")}
          >
            Reject batch
          </Button>
        </div>
      ) : null}
    </div>
  );
}

const LAYER_NAME: Record<string, string> = {
  parse: "CV reading",
  retrieval: "Right CVs and ranking",
  scoring: "Scoring",
};
const pct = (v: number | null) => (v === null ? "—" : `${Math.round(v * 100)}%`);

/** Matching quality over time, the outcome link and calibration (HR head, CBO, owners). */
export function MatchTrend() {
  const load = useServerFn(matchQualityTrend);
  const q = useQuery({ queryKey: ["match_quality_trend"], queryFn: () => load() });
  const d = q.data;
  return (
    <section className="space-y-3">
      <h2 className="text-sm font-semibold">Matching quality over time</h2>
      {d?.trend.length ? (
        <div className="panel overflow-x-auto">
          <table className="w-full text-sm">
            <caption className="sr-only">Matching quality by month</caption>
            <thead className="text-xs text-muted-foreground">
              <tr className="border-b border-border">
                <th scope="col" className="p-2 text-left font-medium">
                  Month
                </th>
                <th scope="col" className="p-2 text-right font-medium">
                  Reviews
                </th>
                <th scope="col" className="p-2 text-right font-medium">
                  Judged good
                </th>
                {Object.values(LAYER_NAME).map((l) => (
                  <th key={l} scope="col" className="p-2 text-right font-medium">
                    {l}
                  </th>
                ))}
                <th scope="col" className="p-2 text-right font-medium">
                  Hiring agreed with reviewer
                </th>
              </tr>
            </thead>
            <tbody>
              {d.trend.map((m) => (
                <tr key={m.month} className="border-b border-border last:border-0">
                  <th scope="row" className="num p-2 text-left font-normal">
                    {m.month}
                  </th>
                  <td className="num p-2 text-right">{m.reviews}</td>
                  <td className="num p-2 text-right">{pct(m.judgedGood)}</td>
                  <td className="num p-2 text-right">{pct(m.layers.parse)}</td>
                  <td className="num p-2 text-right">{pct(m.layers.retrieval)}</td>
                  <td className="num p-2 text-right">{pct(m.layers.scoring)}</td>
                  <td className="num p-2 text-right">
                    {m.outcomes.linked ? `${m.outcomes.agreed} of ${m.outcomes.linked}` : "—"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">
          {q.isLoading ? "Loading…" : "No reviews in the last six months."}
        </p>
      )}
      <p className="text-xs text-muted-foreground">
        Layers show how often reviewers agreed with the AI. Hiring agreed: of the reviewed results
        whose candidate has since moved on (second interview or further, or rejected), how many went
        the way the reviewer said.
      </p>
      {d ? (
        <ul className="flex flex-wrap gap-2 text-xs">
          {d.calibration.map((c) => (
            <li key={c.layer} className="rounded-md border border-border px-2 py-1">
              {LAYER_NAME[c.layer]}:{" "}
              {c.calibrated
                ? `% sure calibrated from ${c.answers} answers`
                : `% sure not calibrated yet (${c.answers} of ${c.needed} answers)`}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

/** The regression set and reviewer weights (HR head, CBO, owners). */
export function MatchHealth() {
  const load = useServerFn(matchEvalHealth);
  const q = useQuery({ queryKey: ["match_eval_health"], queryFn: () => load() });
  const d = q.data;
  const last = d?.regression[0];
  return (
    <section className="space-y-3">
      <h2 className="text-sm font-semibold">Regression set and reviewers</h2>
      <p className="text-sm">
        {last && last.checked === 0
          ? `No corrections in the set yet (checked ${new Date(last.runAt).toLocaleDateString()}): approved batches add the answers that corrected the AI, and they are re-checked every night.`
          : last
            ? `Of ${last.checked} corrections from approved batches still on record, the system now gets ${last.passing} right (${Math.round((last.passing / Math.max(1, last.checked)) * 100)}%), checked ${new Date(last.runAt).toLocaleDateString()}.`
            : "No regression run yet: corrections join the set when a batch is approved, and are re-checked every night."}
      </p>
      {d?.reviewers.length ? (
        <div className="panel overflow-x-auto">
          <table className="w-full text-sm">
            <caption className="sr-only">How much each reviewer's answers count</caption>
            <thead className="text-xs text-muted-foreground">
              <tr className="border-b border-border">
                <th scope="col" className="p-2 text-left font-medium">
                  Reviewer
                </th>
                <th scope="col" className="p-2 text-right font-medium">
                  Shared questions
                </th>
                <th scope="col" className="p-2 text-right font-medium">
                  Agreement (κ)
                </th>
                <th scope="col" className="p-2 text-right font-medium">
                  Outcomes
                </th>
                <th scope="col" className="p-2 text-right font-medium">
                  Answers count
                </th>
              </tr>
            </thead>
            <tbody>
              {d.reviewers.map((r) => (
                <tr key={r.reviewer} className="border-b border-border last:border-0">
                  <th scope="row" className="p-2 text-left font-normal">
                    {r.reviewer}
                  </th>
                  <td className="num p-2 text-right">{r.overlaps}</td>
                  <td className="num p-2 text-right">
                    {r.kappa === null ? "—" : r.kappa.toFixed(2)}
                  </td>
                  <td className="num p-2 text-right">
                    {r.outcomes
                      ? `${Math.round((r.outcomeAgreement ?? 0) * 100)}% of ${r.outcomes}`
                      : "—"}
                  </td>
                  <td className="num p-2 text-right">{Math.round(r.weight * 100)}%</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      <p className="text-xs text-muted-foreground">
        A reviewer's answers count fully until there is enough to judge: from 20 questions shared
        with other reviewers their agreement (Cohen's κ) sets the weight (30% at least), and from 10
        hiring outcomes how often hiring went their way adjusts it.
      </p>
    </section>
  );
}
