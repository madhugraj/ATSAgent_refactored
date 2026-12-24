/**
 * Match reviews in the page (docs/match-evaluation-plan.md §7.1): "Good
 * result?" thumbs on every scored row, the "What's wrong?" sheet a thumbs down
 * opens, and "Missing someone?" for a CV the agents never showed.
 *
 * The thumbs judge the AI only. They never move a candidate: Shortlist, Hold,
 * Reject and Override stay the hiring decision. Every answer is a fixed choice
 * from the form the server built for this JD and this CV.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { Loader2, ThumbsDown, ThumbsUp } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import type { MatchConfidence } from "@/lib/match-confidence";
import {
  ISSUES,
  needsCitation,
  type AnswerInput,
  type IssueKey,
  type ReviewItem,
  type ReviewLayer,
  type ReviewSubject,
  type Verdict,
} from "@/lib/match-review";
import {
  findUnsurfacedCandidate,
  getReviewForm,
  recordMatchVerdict,
  saveReviewAnswers,
} from "@/lib/match-review.functions";
import { useCanReviewMatches, useMyVerdicts } from "./use-match-review";

export type ReviewTarget = {
  requisitionId: string;
  candidateId: string;
  subjectKind: ReviewSubject;
  label: string;
  /** Answers Aditi filled in from the person's chat message, to check before saving. */
  prefill?: { messageId: string; answers: AnswerInput[] } | undefined;
  /** The workbench run this review is given in (Matching quality). */
  evalRunId?: string | undefined;
};

/** "Good result?" — thumbs up records it; thumbs down records it and opens the form. */
export function ThumbVote({
  target,
  verdict,
  onReview,
  compact = false,
}: {
  target: ReviewTarget;
  verdict: Verdict | null;
  onReview: (t: ReviewTarget) => void;
  /** Smaller buttons and no "Good result?" label (the chat list). */
  compact?: boolean;
}) {
  const qc = useQueryClient();
  const record = useServerFn(recordMatchVerdict);
  const m = useMutation({
    mutationFn: (v: Verdict | null) =>
      record({
        data: {
          requisitionId: target.requisitionId,
          candidateId: target.candidateId,
          subjectKind: target.subjectKind,
          verdict: v,
          evalRunId: target.evalRunId ?? null,
        },
      }),
    onSuccess: (_r, v) => {
      void qc.invalidateQueries({ queryKey: ["match_verdicts", target.requisitionId] });
      if (target.evalRunId) void qc.invalidateQueries({ queryKey: ["match_eval_queue"] });
      if (v === "up") toast.success("Recorded: this result is good.");
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : "Could not record that."),
  });
  const tone = (on: boolean, down: boolean) =>
    on
      ? down
        ? "border-amber-500/60 bg-amber-500/10 text-amber-800 dark:text-amber-300"
        : "border-primary/60 bg-primary/10 text-primary"
      : "";
  return (
    <div
      role="group"
      aria-label={`Is this result good for ${target.label}?`}
      className="flex items-center gap-1"
    >
      {compact ? null : (
        <span className="hidden text-xs text-muted-foreground sm:inline">Good result?</span>
      )}
      <Button
        type="button"
        size="icon"
        variant="outline"
        className={`${compact ? "size-7" : "size-9"} ${tone(verdict === "up", false)}`}
        aria-label="Good result"
        aria-pressed={verdict === "up"}
        disabled={m.isPending}
        onClick={() => m.mutate(verdict === "up" ? null : "up")}
      >
        <ThumbsUp className="size-4" />
      </Button>
      <Button
        type="button"
        size="icon"
        variant="outline"
        className={`${compact ? "size-7" : "size-9"} ${tone(verdict === "down", true)}`}
        aria-label="Something is wrong with this result"
        aria-pressed={verdict === "down"}
        disabled={m.isPending}
        onClick={() => {
          if (verdict !== "down") m.mutate("down");
          onReview(target);
        }}
      >
        <ThumbsDown className="size-4" />
      </Button>
    </div>
  );
}

type Draft = {
  answer: string;
  reasonCode: string | null;
  claimId: string | null;
  corrected: string;
};
const itemId = (i: Pick<ReviewItem, "layer" | "key">) => `${i.layer}|${i.key}`;
/** Questions at or above this confidence fold away until asked for. */
const SURE = 0.9;

const SECTION_TITLE: Record<ReviewLayer, string> = {
  retrieval: "Should this CV be in the results?",
  scoring: "Which part of the score is off?",
  rank: "Ranking",
  parse: "What was read wrong?",
};

/** The "What's wrong?" form for one result, built on the server for this JD and CV. */
export function ReviewSheet({
  target,
  onClose,
}: {
  target: ReviewTarget | null;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const load = useServerFn(getReviewForm);
  const save = useServerFn(saveReviewAnswers);
  const form = useQuery({
    queryKey: [
      "match_review_form",
      target?.requisitionId,
      target?.candidateId,
      target?.subjectKind,
    ],
    queryFn: () =>
      load({
        data: {
          requisitionId: target!.requisitionId,
          candidateId: target!.candidateId,
          subjectKind: target!.subjectKind,
        },
      }),
    enabled: Boolean(target),
    staleTime: 0,
  });
  const openedAt = useRef(Date.now());
  const [issues, setIssues] = useState<IssueKey[]>([]);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});

  // Start from my earlier answers on this result, if any.
  useEffect(() => {
    if (!target) return;
    openedAt.current = Date.now();
    // Aditi's filled-in answers, when the review comes from chat; else my earlier ones.
    const mine: Record<
      string,
      { answer: string; reasonCode: string | null; claimId: string | null }
    > = target.prefill
      ? Object.fromEntries(
          target.prefill.answers.map((a) => [
            `${a.layer}|${a.key}`,
            { answer: a.answer, reasonCode: a.reasonCode ?? null, claimId: a.claimId ?? null },
          ]),
        )
      : (form.data?.mine?.answers ?? {});
    const restored: Record<string, Draft> = {};
    for (const [k, a] of Object.entries(mine))
      restored[k] = {
        answer: a.answer,
        reasonCode: a.reasonCode,
        claimId: a.claimId,
        corrected: "",
      };
    setDrafts(restored);
    const layers = new Set(Object.keys(mine).map((k) => k.split("|")[0]));
    const picked = ISSUES.filter((i) => i.layers.some((l) => layers.has(l))).map((i) => i.key);
    setIssues(target.subjectKind === "unsurfaced" ? ["wrong", "score"] : picked);
  }, [target, form.data]);

  const visible = useMemo(() => {
    const layers = new Set<ReviewLayer>(
      ISSUES.filter((i) => issues.includes(i.key)).flatMap((i) => [...i.layers]),
    );
    return (form.data?.items ?? []).filter((i) => layers.has(i.layer));
  }, [form.data, issues]);
  // Least sure first; questions the system is at least 90% sure of fold away (plan §5).
  const [showSure, setShowSure] = useState<Set<ReviewLayer>>(new Set());
  useEffect(() => setShowSure(new Set()), [target]);
  const sure = (i: ReviewItem) =>
    (i.confidence ?? 0) >= SURE && !drafts[itemId(i)]?.answer && !showSure.has(i.layer);
  const sections = (["retrieval", "scoring", "rank", "parse"] as const)
    .map((layer) => {
      const all = visible
        .filter((i) => i.layer === layer)
        .sort((a, b) => (a.confidence ?? 0.5) - (b.confidence ?? 0.5));
      return { layer, items: all.filter((i) => !sure(i)), folded: all.filter(sure).length };
    })
    .filter((s) => s.items.length || s.folded);

  const setDraft = (item: ReviewItem, patch: Partial<Draft>) =>
    setDrafts((d) => {
      const cur = d[itemId(item)] ?? { answer: "", reasonCode: null, claimId: null, corrected: "" };
      const next = { ...cur, ...patch };
      if (patch.answer !== undefined && patch.answer !== cur.answer) next.reasonCode = null;
      return { ...d, [itemId(item)]: next };
    });

  const answered = visible.filter((i) => drafts[itemId(i)]?.answer);
  const uncited = answered.filter((i) => {
    const d = drafts[itemId(i)]!;
    return needsCitation(i, d.answer) && !d.claimId;
  });

  const m = useMutation({
    mutationFn: () =>
      save({
        data: {
          requisitionId: target!.requisitionId,
          candidateId: target!.candidateId,
          subjectKind: target!.subjectKind,
          verdict: "down",
          durationMs: Date.now() - openedAt.current,
          copilotMessageId: target!.prefill?.messageId ?? null,
          evalRunId: target!.evalRunId ?? null,
          answers: answered.map((i) => {
            const d = drafts[itemId(i)]!;
            return {
              layer: i.layer,
              key: i.key,
              answer: d.answer,
              reasonCode: d.reasonCode,
              claimId: needsCitation(i, d.answer) ? d.claimId : null,
              correctedValue:
                i.layer === "parse" && d.answer === "wrong" ? d.corrected || null : null,
            };
          }),
        },
      }),
    onSuccess: (r) => {
      void qc.invalidateQueries({ queryKey: ["match_verdicts", target!.requisitionId] });
      void qc.invalidateQueries({ queryKey: ["match_review_form"] });
      void qc.invalidateQueries({ queryKey: ["match_eval_queue"] });
      const n = (k: number, one: string, many: string) => `${k} ${k === 1 ? one : many}`;
      const notes = [
        r.notCounted
          ? `${n(r.notCounted, "answer won't", "answers won't")} count until you point at the CV line.`
          : "",
        r.contradicts
          ? `${n(r.contradicts, "answer says", "answers say")} missing although the AI cited a line from this CV, so an admin will check before it counts.`
          : "",
      ].filter(Boolean);
      toast.success(
        `Saved ${n(r.saved, "answer", "answers")}. ${notes.length ? notes.join(" ") : "Thank you."}`,
      );
      onClose();
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : "Could not save the review."),
  });

  const claims = form.data?.claims ?? [];
  return (
    <Sheet open={Boolean(target)} onOpenChange={(o) => (o ? null : onClose())}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-xl">
        <SheetHeader>
          <SheetTitle>
            {target?.subjectKind === "unsurfaced"
              ? "Report a missed CV"
              : "What's wrong with this result?"}
          </SheetTitle>
          <SheetDescription>
            {target?.label}
            {form.data ? ` · built from ${form.data.builtFrom}` : ""}. This judges the AI only; it
            never moves the candidate.
          </SheetDescription>
          {target?.prefill ? (
            <p className="rounded-md border border-primary/30 bg-primary/5 px-3 py-2 text-xs text-foreground">
              Aditi filled these answers in from what you told her. Check each one, change what is
              wrong, then press Save. Nothing is saved until you do.
            </p>
          ) : null}
        </SheetHeader>

        {form.isLoading ? (
          <p className="mt-6 flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" /> Building the questions…
          </p>
        ) : form.isError ? (
          <p className="mt-6 text-sm text-destructive">
            {form.error instanceof Error ? form.error.message : "Could not load this result."}
          </p>
        ) : (
          <div className="mt-5 space-y-5">
            {target?.subjectKind !== "unsurfaced" ? (
              <div role="group" aria-label="Pick all that apply" className="flex flex-wrap gap-2">
                {ISSUES.map((i) => {
                  const on = issues.includes(i.key);
                  return (
                    <Button
                      key={i.key}
                      type="button"
                      size="sm"
                      variant={on ? "default" : "outline"}
                      aria-pressed={on}
                      onClick={() =>
                        setIssues((s) => (on ? s.filter((x) => x !== i.key) : [...s, i.key]))
                      }
                    >
                      {i.label}
                    </Button>
                  );
                })}
              </div>
            ) : null}
            {issues.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                Your thumbs down is recorded. Pick what's wrong to tell the system more.
              </p>
            ) : issues.length === 1 && issues[0] === "other" ? (
              <p className="text-sm text-muted-foreground">
                Your thumbs down is recorded. If the problem is one of the others, pick it too.
              </p>
            ) : null}

            {sections.map((s) => (
              <section key={s.layer} className="space-y-3 border-t border-border pt-4">
                <h3 className="text-sm font-semibold">{SECTION_TITLE[s.layer]}</h3>
                {s.items.map((item) => {
                  const d = drafts[itemId(item)];
                  const reasons = d ? (item.reasonsFor[d.answer] ?? []) : [];
                  const cite = d ? needsCitation(item, d.answer) : false;
                  return (
                    <div key={item.key} className="space-y-2">
                      <div>
                        <p className="text-sm font-medium">{item.label}</p>
                        <p className="text-xs text-muted-foreground">
                          {item.ai !== null ? `AI: ${item.ai}` : null}
                          {item.ai !== null && item.detail ? " · " : null}
                          {item.detail}
                          {typeof item.confidence === "number"
                            ? ` · ${Math.round(item.confidence * 100)}% sure`
                            : null}
                        </p>
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {item.options.map((o) => (
                          <Button
                            key={o.value}
                            type="button"
                            size="sm"
                            variant={d?.answer === o.value ? "default" : "outline"}
                            aria-pressed={d?.answer === o.value}
                            onClick={() => setDraft(item, { answer: o.value })}
                          >
                            {o.label}
                          </Button>
                        ))}
                      </div>
                      {reasons.length ? (
                        <div role="group" aria-label="Why?" className="flex flex-wrap gap-1.5">
                          {reasons.map((r) => (
                            <Button
                              key={r.key}
                              type="button"
                              size="sm"
                              variant={d?.reasonCode === r.key ? "secondary" : "ghost"}
                              aria-pressed={d?.reasonCode === r.key}
                              onClick={() => setDraft(item, { reasonCode: r.key })}
                            >
                              {r.label}
                            </Button>
                          ))}
                        </div>
                      ) : null}
                      {cite ? (
                        <div className="space-y-1">
                          <Label className="text-xs">Which line of the CV shows it?</Label>
                          <Select
                            value={d?.claimId ?? undefined}
                            onValueChange={(v) => setDraft(item, { claimId: v })}
                          >
                            <SelectTrigger className="h-9">
                              <SelectValue
                                placeholder={
                                  claims.length
                                    ? "Pick the CV line"
                                    : "No CV lines read for this candidate"
                                }
                              />
                            </SelectTrigger>
                            <SelectContent>
                              {claims.map((c) => (
                                <SelectItem key={c.id} value={c.id}>
                                  {c.label}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                          {!d?.claimId ? (
                            <p className="text-xs text-amber-700 dark:text-amber-400">
                              Without a CV line this answer is kept but won't count.
                            </p>
                          ) : null}
                        </div>
                      ) : null}
                      {item.layer === "parse" && d?.answer === "wrong" ? (
                        <div className="space-y-1">
                          <Label htmlFor={`fix-${item.key}`} className="text-xs">
                            Correct value (optional)
                          </Label>
                          <Input
                            id={`fix-${item.key}`}
                            className="h-9"
                            maxLength={500}
                            value={d.corrected}
                            onChange={(e) => setDraft(item, { corrected: e.target.value })}
                          />
                        </div>
                      ) : null}
                    </div>
                  );
                })}
                {s.folded ? (
                  <Button
                    type="button"
                    variant="link"
                    size="sm"
                    className="h-auto px-0 text-xs"
                    onClick={() => setShowSure((x) => new Set([...x, s.layer]))}
                  >
                    Show {s.folded} the system is sure of
                  </Button>
                ) : null}
              </section>
            ))}

            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-4">
              <p className="text-xs text-muted-foreground">
                {answered.length} answered
                {uncited.length ? ` · ${uncited.length} need a CV line to count` : ""}
              </p>
              <div className="flex gap-2">
                <Button type="button" variant="ghost" onClick={onClose}>
                  Close
                </Button>
                <Button
                  type="button"
                  disabled={m.isPending || answered.length === 0}
                  onClick={() => m.mutate()}
                >
                  {m.isPending ? <Loader2 className="size-4 animate-spin" /> : null}
                  Save
                </Button>
              </div>
            </div>
          </div>
        )}
      </SheetContent>
    </Sheet>
  );
}

/** "Missing someone?": find a pool CV the agents didn't bring and report it. */
export function MissingSomeone({
  requisitionId,
  onPick,
}: {
  requisitionId: string;
  onPick: (t: ReviewTarget) => void;
}) {
  const find = useServerFn(findUnsurfacedCandidate);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [term, setTerm] = useState("");
  useEffect(() => {
    const t = setTimeout(() => setTerm(query.trim()), 300);
    return () => clearTimeout(t);
  }, [query]);
  const q = useQuery({
    queryKey: ["match_unsurfaced", requisitionId, term],
    queryFn: () => find({ data: { requisitionId, query: term } }),
    enabled: open && term.length >= 2,
  });
  if (!open)
    return (
      <Button
        type="button"
        variant="link"
        size="sm"
        className="h-auto px-0"
        onClick={() => setOpen(true)}
      >
        Missing someone?
      </Button>
    );
  return (
    <div className="space-y-2 rounded-md border border-border p-3">
      <Label htmlFor="missing-search" className="text-xs">
        Find a CV the agents should have brought (name or skill)
      </Label>
      <Input
        id="missing-search"
        className="h-9"
        value={query}
        autoFocus
        onChange={(e) => setQuery(e.target.value)}
        placeholder="e.g. a name or “Kubernetes”"
      />
      {q.isFetching ? <p className="text-xs text-muted-foreground">Searching…</p> : null}
      {q.data?.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          No one outside this role's pipeline matches.
        </p>
      ) : null}
      <ul className="space-y-1">
        {(q.data ?? []).map((c) => (
          <li key={c.candidateId}>
            <button
              type="button"
              className="w-full rounded-md px-2 py-1.5 text-left text-sm hover:bg-muted"
              onClick={() => {
                onPick({
                  requisitionId,
                  candidateId: c.candidateId,
                  subjectKind: "unsurfaced",
                  label: c.name,
                });
                setOpen(false);
                setQuery("");
              }}
            >
              <span className="font-medium">{c.name}</span>
              <span className="text-xs text-muted-foreground">
                {" "}
                · {c.experienceYears ?? "?"} yrs{c.location ? ` · ${c.location}` : ""} ·{" "}
                {c.poolRank ? `pool rank #${c.poolRank}` : "not ranked"}
              </span>
            </button>
          </li>
        ))}
      </ul>
      <Button type="button" variant="ghost" size="sm" onClick={() => setOpen(false)}>
        Cancel
      </Button>
    </div>
  );
}

/**
 * Match reviews on one of Aditi's answers (plan §7.4): thumbs for each result
 * she listed, and the review she filled in, which opens the sheet to check and
 * save. She never saves a review herself.
 */
export function ChatReviews({
  messageId,
  targets,
  draft,
}: {
  messageId: string;
  targets: ReviewTarget[];
  draft: (ReviewTarget & { answers: AnswerInput[] }) | null;
}) {
  const [reviewing, setReviewing] = useState<ReviewTarget | null>(null);
  const canReview = useCanReviewMatches();
  const verdictOf = useMyVerdicts(targets[0]?.requisitionId, canReview && targets.length > 0);
  if (!canReview) return null;
  return (
    <div className="space-y-2">
      {draft ? (
        <div className="rounded-xl border border-primary/30 bg-primary/5 p-2.5">
          <p className="text-xs font-medium text-foreground">
            Review of {draft.label}: {draft.answers.length}{" "}
            {draft.answers.length === 1 ? "answer" : "answers"} filled in
          </p>
          <p className="mt-1 text-[0.6875rem] leading-snug text-muted-foreground">
            Nothing is saved until you check the answers and press Save.
          </p>
          <Button
            type="button"
            size="sm"
            className="mt-2 h-7 text-xs"
            onClick={() =>
              setReviewing({ ...draft, prefill: { messageId, answers: draft.answers } })
            }
          >
            Check and save
          </Button>
        </div>
      ) : null}
      {targets.length ? (
        <div className="rounded-xl border border-border/60 p-2" aria-label="Rate these results">
          <p className="px-1 pb-1 text-[0.6875rem] text-muted-foreground">
            Rate these results — this judges the AI only.
          </p>
          <ul className="divide-y divide-border/50">
            {targets.map((t) => (
              <li
                key={`${t.candidateId}|${t.subjectKind}`}
                className="flex items-center justify-between gap-2 px-1 py-1"
              >
                <span className="truncate text-xs">{t.label}</span>
                <ThumbVote
                  target={t}
                  verdict={verdictOf(t.candidateId, t.subjectKind)}
                  onReview={setReviewing}
                  compact
                />
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <ReviewSheet target={reviewing} onClose={() => setReviewing(null)} />
    </div>
  );
}

/**
 * How sure the system is of this result (plan §6): the weakest of the CV read,
 * the ranking and the score, with a ± band and the two least sure reasons.
 */
export function ConfidenceBadge({ c }: { c: MatchConfidence | null }) {
  if (!c) return null;
  const pct = Math.round(c.value * 100);
  const tone =
    c.value >= 0.85
      ? "border-emerald-500/40 text-emerald-700 dark:text-emerald-300"
      : c.value >= 0.65
        ? "border-border text-muted-foreground"
        : "border-amber-500/50 text-amber-800 dark:text-amber-300";
  const layers = [
    c.parse !== null ? `CV read ${Math.round(c.parse * 100)}%` : null,
    c.retrieval !== null ? `ranking ${Math.round(c.retrieval * 100)}%` : null,
    c.scoring !== null ? `score ${Math.round(c.scoring * 100)}%` : null,
  ].filter(Boolean);
  const title = [
    `How sure the system is of this result: ${pct}% ± ${Math.round(c.band * 100)} (the weakest of ${layers.join(", ")}).`,
    ...c.reasons,
    ...(c.calibrated ? ["Calibrated against how often your reviewers agreed at this level."] : []),
  ].join("\n");
  return (
    <span
      className={`num inline-flex h-6 items-center rounded-full border px-2 text-[0.6875rem] ${tone}`}
      title={title}
      aria-label={title}
    >
      {c.value < 0.65 ? "Check · " : ""}
      {pct}% sure
    </span>
  );
}
