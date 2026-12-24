/**
 * Matching quality — the evaluation workbench (docs/match-evaluation-plan.md
 * §7.3, phase 3). Overview: approved roles with their reviews and last run.
 * A run: the sampled results, least sure and most important first, reviewed
 * with the same fixed answers, with the role's measured agreement and the
 * stop rule. Report: before and after, where it went wrong, the missed-CV
 * estimate and the trust checks. Reviews judge the AI only and never move a
 * candidate.
 */
import { Link, createFileRoute, useNavigate } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { z } from "zod";

import { EmptyState, PageHeader } from "@/components/ats";
import { ReviewSheet, ThumbVote, type ReviewTarget } from "@/components/match-review/MatchReview";
import { useCanReviewMatches } from "@/components/match-review/use-match-review";
import {
  MatchFixes,
  MatchHealth,
  MatchTrend,
  ReviewBatches,
  useIsMatchDecider,
} from "@/components/match-review/MatchFixes";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { useOrg } from "@/hooks/useOrg";
import {
  completeEvalRun,
  evalOverview,
  evalQueue,
  evalReport,
  setProbeBudget,
  startEvalRun,
} from "@/lib/match-eval.functions";
import { saveReviewAnswers } from "@/lib/match-review.functions";
import type { ReviewLayer } from "@/lib/match-review";
import { requireRouteCapability } from "@/lib/route-guard";

export const Route = createFileRoute("/match-quality")({
  beforeLoad: requireRouteCapability,
  validateSearch: z.object({
    run: z.string().uuid().optional(),
    view: z.enum(["review", "report"]).optional(),
  }),
  head: () => ({ meta: [{ title: "Matching quality — ATSIQ" }] }),
  component: MatchQualityPage,
});

const STRATUM: Record<string, string> = {
  top: "Top 10",
  cutoff: "Near the cut-off",
  low_confidence: "Low confidence",
  spot_check: "Spot check",
  never_shown: "Never shown",
};

const LAYER_LABEL: Record<ReviewLayer, string> = {
  parse: "CV reading",
  retrieval: "Right CVs brought",
  scoring: "Scoring",
  rank: "Ranking",
};

const LAYER_ORDER: ReviewLayer[] = ["parse", "retrieval", "scoring", "rank"];
const answers = (n: number) => `${n} ${n === 1 ? "answer" : "answers"}`;

const pct = (v: number | null | undefined) =>
  v === null || v === undefined ? "—" : `${Math.round(v * 100)}%`;

function MatchQualityPage() {
  const { run, view } = Route.useSearch();
  const can = useCanReviewMatches();
  const { isLoading } = useOrg();
  if (!isLoading && !can)
    return (
      <div className="space-y-6">
        <PageHeader title="Matching quality" />
        <EmptyState title="Recruiters, the HR head and the CBO review matching quality." />
      </div>
    );
  if (run && view === "report") return <RunReport runId={run} />;
  if (run) return <RunReview runId={run} />;
  return <Overview />;
}

/* ---------------------------------------------------------------- overview */

function Overview() {
  const load = useServerFn(evalOverview);
  const start = useServerFn(startEvalRun);
  const navigate = useNavigate();
  const q = useQuery({ queryKey: ["match_eval_overview"], queryFn: () => load() });
  const [probe, setProbe] = useState(true);
  const decider = useIsMatchDecider();
  const m = useMutation({
    mutationFn: (requisitionId: string) => start({ data: { requisitionId, probe } }),
    onSuccess: (r) => {
      if (r.existing) toast.info("This role already has a run open — continuing it.");
      void navigate({ to: "/match-quality", search: { run: r.runId } });
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : "Could not start the run."),
  });
  return (
    <div className="space-y-6">
      <PageHeader
        title="Matching quality"
        description="Check whether the agents brought the right CVs, scored them correctly and read them correctly. Reviews judge the AI only — they never move a candidate."
      />
      <div className="panel flex flex-wrap items-center gap-4 p-4">
        <div className="flex items-center gap-2">
          <Switch id="probe" checked={probe} onCheckedChange={setProbe} />
          <Label htmlFor="probe" className="text-sm">
            Also check CVs never shown with the AI review
          </Label>
        </div>
        <span className="text-xs text-muted-foreground">
          Up to {q.data?.probeBudget ?? 20} AI reviews per run, counted in AI usage.
        </span>
        <ProbeBudget current={q.data?.probeBudget ?? null} />
      </div>
      {q.data?.roles.length ? (
        <div className="panel divide-y">
          {q.data.roles.map((r) => (
            <div key={r.requisitionId} className="flex flex-wrap items-center gap-3 p-4">
              <div className="min-w-[12rem] flex-1">
                <div className="truncate font-medium">{r.title}</div>
                <div className="num text-xs text-muted-foreground">{r.code}</div>
              </div>
              <span className="text-xs text-muted-foreground">
                {r.reviews} reviews{r.down ? ` · ${r.down} 👎` : ""}
              </span>
              {r.lastRun ? (
                <Link
                  to="/match-quality"
                  search={{
                    run: r.lastRun.id,
                    view: r.lastRun.status === "done" ? "report" : undefined,
                  }}
                  className="text-xs underline underline-offset-2"
                >
                  {r.lastRun.status === "done"
                    ? `Last run: ${pct(r.lastRun.agreement)} good`
                    : "Run open — continue"}
                </Link>
              ) : null}
              <Button
                size="sm"
                variant="outline"
                disabled={m.isPending}
                onClick={() => m.mutate(r.requisitionId)}
              >
                {r.lastRun?.status === "open" ? "Continue" : "Evaluate"}
              </Button>
            </div>
          ))}
        </div>
      ) : q.isLoading ? null : (
        <EmptyState title="No approved roles to evaluate yet" />
      )}
      <MatchFixes />
      {decider ? <ReviewBatches /> : null}
      {decider ? <MatchTrend /> : null}
      {decider ? <MatchHealth /> : null}
    </div>
  );
}

function ProbeBudget({ current }: { current: number | null }) {
  const { isOwner } = useOrg();
  const set = useServerFn(setProbeBudget);
  const qc = useQueryClient();
  const [v, setV] = useState("");
  useEffect(() => {
    if (current !== null) setV(String(current));
  }, [current]);
  const m = useMutation({
    mutationFn: (budget: number) => set({ data: { budget } }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["match_eval_overview"] });
      toast.success("Probe budget saved.");
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : "Could not save."),
  });
  if (!isOwner) return null;
  const n = Number(v);
  const valid = Number.isInteger(n) && n >= 0 && n <= 100;
  return (
    <form
      className="ml-auto flex items-center gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (valid) m.mutate(n);
      }}
    >
      <Label htmlFor="probe-budget" className="text-xs">
        Probe budget (owners)
      </Label>
      <Input
        id="probe-budget"
        className="h-8 w-20"
        inputMode="numeric"
        value={v}
        onChange={(e) => setV(e.target.value)}
        aria-invalid={!valid}
      />
      <Button size="sm" variant="outline" type="submit" disabled={!valid || m.isPending}>
        Save
      </Button>
    </form>
  );
}

/* -------------------------------------------------------------------- run */

function RunReview({ runId }: { runId: string }) {
  const load = useServerFn(evalQueue);
  const complete = useServerFn(completeEvalRun);
  const navigate = useNavigate();
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ["match_eval_queue", runId],
    queryFn: () => load({ data: { runId } }),
  });
  const [target, setTarget] = useState<ReviewTarget | null>(null);
  const done = useMutation({
    mutationFn: () => complete({ data: { runId } }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["match_eval_overview"] });
      void navigate({ to: "/match-quality", search: { run: runId, view: "report" } });
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : "Could not finish the run."),
  });
  const d = q.data;
  if (!d) return <PageHeader title="Matching quality" />;
  if (d.run.status === "done")
    return (
      <div className="space-y-6">
        <PageHeader title="Matching quality" />
        <EmptyState title="This run is finished." />
        <Link to="/match-quality" search={{ run: runId, view: "report" }} className="underline">
          See the report
        </Link>
      </div>
    );
  const target0 = (c: (typeof d.todo)[number]): ReviewTarget => ({
    requisitionId: d.run.requisitionId,
    candidateId: c.candidateId,
    subjectKind: c.subjectKind,
    label: c.label,
    evalRunId: runId,
  });
  return (
    <div className="space-y-6">
      <PageHeader
        title="Matching quality — review"
        description="Least sure and most important first. Thumbs up when the result is right; thumbs down to say what is wrong."
        actions={
          <div className="flex gap-2">
            <Button asChild variant="ghost" size="sm">
              <Link to="/match-quality">All roles</Link>
            </Button>
            <Button size="sm" onClick={() => done.mutate()} disabled={done.isPending}>
              Finish and see report
            </Button>
          </div>
        }
      />
      <Measure
        measure={d.measure}
        stop={d.stop}
        done={d.done.length}
        todo={d.todo.length}
        probe={d.run.probe}
      />
      {d.todo.length ? (
        <ol className="panel divide-y">
          {d.todo.map((c) => (
            <li
              key={`${c.candidateId}|${c.subjectKind}`}
              className="flex flex-wrap items-center gap-3 p-4"
            >
              <div className="min-w-[12rem] flex-1">
                <div className="truncate font-medium">{c.label}</div>
                <div className="flex flex-wrap gap-1.5 pt-1 text-xs text-muted-foreground">
                  <Badge variant="outline">{STRATUM[c.stratum] ?? c.stratum}</Badge>
                  {c.confidence !== null ? <span>{pct(c.confidence)} sure</span> : null}
                  {c.probeScore !== null ? <span>· AI probe {c.probeScore}</span> : null}
                  {c.overlap ? <span>· also asked of a second reviewer</span> : null}
                </div>
              </div>
              {c.subjectKind === "unsurfaced" ? (
                <Belongs runId={runId} target={target0(c)} />
              ) : (
                <ThumbVote target={target0(c)} verdict={null} onReview={setTarget} />
              )}
            </li>
          ))}
        </ol>
      ) : (
        <EmptyState title="Nothing left for you in this run." />
      )}
      <ReviewSheet target={target} onClose={() => setTarget(null)} />
    </div>
  );
}

/** A CV never shown: should it have been? One fixed answer, no sheet needed. */
function Belongs({ runId, target }: { runId: string; target: ReviewTarget }) {
  const save = useServerFn(saveReviewAnswers);
  const qc = useQueryClient();
  const shownAt = useRef(Date.now());
  const m = useMutation({
    mutationFn: (belongs: boolean) =>
      save({
        data: {
          requisitionId: target.requisitionId,
          candidateId: target.candidateId,
          subjectKind: "unsurfaced",
          // The system was wrong only if it should have been shown.
          verdict: belongs ? "down" : "up",
          durationMs: Date.now() - shownAt.current,
          evalRunId: runId,
          answers: [{ layer: "retrieval", key: "belongs", answer: belongs ? "yes" : "no" }],
        },
      }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["match_eval_queue"] }),
    onError: (e) => toast.error(e instanceof Error ? e.message : "Could not save that."),
  });
  return (
    <div
      role="group"
      aria-label={`Should ${target.label} have been shown?`}
      className="flex gap-1.5"
    >
      <Button size="sm" variant="outline" disabled={m.isPending} onClick={() => m.mutate(true)}>
        Should have been shown
      </Button>
      <Button size="sm" variant="outline" disabled={m.isPending} onClick={() => m.mutate(false)}>
        Rightly left out
      </Button>
    </div>
  );
}

type MeasureData = Awaited<ReturnType<typeof evalQueue>>["measure"];

function Measure({
  measure,
  stop,
  done,
  todo,
  probe,
}: {
  measure: MeasureData;
  stop: string | null;
  done: number;
  todo: number;
  probe: Awaited<ReturnType<typeof evalQueue>>["run"]["probe"];
}) {
  const layers = LAYER_ORDER.map((k) => [k, measure.layers[k]] as const);
  return (
    <div className="panel space-y-3 p-4">
      <div className="flex flex-wrap items-baseline gap-x-6 gap-y-1">
        <span className="text-sm">
          <strong>{done}</strong> reviewed by you · <strong>{todo}</strong> left
        </span>
        <span className="text-sm">
          Results judged good: <strong>{pct(measure.verdict.p)}</strong>
          {measure.verdict.low !== null ? (
            <span className="text-xs text-muted-foreground">
              {" "}
              (likely {pct(measure.verdict.low)}–{pct(measure.verdict.high)},{" "}
              {measure.verdict.answers} {measure.verdict.answers === 1 ? "review" : "reviews"})
            </span>
          ) : null}
        </span>
        {probe?.skipped ? (
          <span className="text-xs text-muted-foreground">{probe.skipped}</span>
        ) : probe ? (
          <span className="text-xs text-muted-foreground">
            Probe: {probe.judged} CVs never shown checked, {probe.likelyMissed} look like good fits.
          </span>
        ) : null}
      </div>
      <div className="grid gap-2 sm:grid-cols-4">
        {layers.map(([layer, l]) => (
          <div key={layer} className="rounded-md border border-border p-2">
            <div className="text-xs text-muted-foreground">{LAYER_LABEL[layer]}</div>
            <div className="text-sm font-medium">
              {l.answers ? `${pct(l.p)} agreed` : "Not measured"}
            </div>
            {l.answers ? (
              <div className="text-xs text-muted-foreground">
                {answers(l.answers)}
                {l.low !== null ? ` · ${pct(l.low)}–${pct(l.high)}` : ""}
              </div>
            ) : null}
          </div>
        ))}
      </div>
      {stop ? (
        <p className="rounded-md bg-primary/10 p-2 text-sm text-primary">
          Enough reviews: {stop} You can finish the run.
        </p>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------ report */

function RunReport({ runId }: { runId: string }) {
  const load = useServerFn(evalReport);
  const q = useQuery({
    queryKey: ["match_eval_report", runId],
    queryFn: () => load({ data: { runId } }),
  });
  const r = q.data;
  if (!r) return <PageHeader title="Matching quality — report" />;
  const layers = LAYER_ORDER.map((k) => [k, r.after.layers[k]] as const);
  return (
    <div className="space-y-6">
      <PageHeader
        title="Matching quality — report"
        description={
          r.run.stopReason ? `Stopped: ${r.run.stopReason}` : "Run still open — figures so far."
        }
        actions={
          <div className="flex gap-2">
            <Button asChild variant="ghost" size="sm">
              <Link to="/match-quality">All roles</Link>
            </Button>
            {r.run.status === "open" ? (
              <Button asChild size="sm" variant="outline">
                <Link to="/match-quality" search={{ run: runId }}>
                  Back to reviewing
                </Link>
              </Button>
            ) : null}
          </div>
        }
      />
      <section className="panel grid gap-4 p-4 sm:grid-cols-3">
        <Stat
          label="Results judged good"
          value={pct(r.after.verdict.p)}
          note={
            r.after.verdict.low !== null
              ? `likely ${pct(r.after.verdict.low)}–${pct(r.after.verdict.high)} · ${r.after.verdict.answers} reviews`
              : "No verdicts yet"
          }
        />
        <Stat
          label="System's own confidence at the start"
          value={pct(r.before.system)}
          note="Mean of the sampled results"
        />
        <Stat
          label="Good CVs likely missed"
          value={r.missedEstimate ? `${r.missedEstimate.low}–${r.missedEstimate.high}` : "—"}
          note={
            r.missedEstimate
              ? `of ${r.missedEstimate.neverShown} never shown · ${r.missedEstimate.checked} checked`
              : "No CVs never shown were checked"
          }
        />
      </section>
      <section className="panel space-y-3 p-4">
        <h2 className="text-sm font-semibold">By layer</h2>
        <div className="grid gap-2 sm:grid-cols-4">
          {layers.map(([layer, l]) => (
            <Stat
              key={layer}
              label={LAYER_LABEL[layer]}
              value={l.answers ? `${pct(l.p)} agreed` : "Not measured"}
              note={l.answers ? `${answers(l.answers)}` : ""}
            />
          ))}
        </div>
      </section>
      <section className="panel space-y-2 p-4">
        <h2 className="text-sm font-semibold">Where it went wrong</h2>
        {r.causes.topDisputed.length ? (
          <ul className="list-disc space-y-1 pl-5 text-sm">
            {r.causes.topDisputed.map((t) => (
              <li key={t.question}>
                {t.question}
                {t.aiSaid ? (
                  <span className="text-muted-foreground"> (AI said “{t.aiSaid}”)</span>
                ) : null}{" "}
                — {t.disputes} {t.disputes === 1 ? "answer" : "answers"} disagreed
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted-foreground">No disagreements recorded.</p>
        )}
        {r.causes.missedReasons.length ? (
          <p className="text-xs text-muted-foreground">
            Why CVs were missed:{" "}
            {r.causes.missedReasons.map((m) => `${m.reason} (${m.count})`).join(", ")}
          </p>
        ) : null}
      </section>
      <section className="panel space-y-1 p-4 text-sm">
        <h2 className="text-sm font-semibold">Can these reviews be trusted?</h2>
        <p>
          Two reviewers on the same result: {r.trust.overlapPairs} pairs, {r.trust.overlapAgreed}{" "}
          agreed.
        </p>
        <p>
          Answers not counted (no CV line cited): {r.trust.notCounted} · rushed reviews (under 5
          seconds, counted half): {r.trust.rushed}
        </p>
        <p className="text-xs text-muted-foreground">
          Sample:{" "}
          {Object.entries(r.strata)
            .map(([k, n]) => `${STRATUM[k] ?? k} ${n}`)
            .join(" · ")}
        </p>
      </section>
    </div>
  );
}

function Stat({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div className="rounded-md border border-border p-3">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="text-lg font-semibold">{value}</div>
      {note ? <div className="text-xs text-muted-foreground">{note}</div> : null}
    </div>
  );
}
