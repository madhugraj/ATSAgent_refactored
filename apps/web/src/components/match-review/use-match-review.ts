/**
 * Hooks for match reviews (docs/match-evaluation-plan.md §7.1): who is asked,
 * and my live thumbs on one role.
 */
import { useQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { useMemo } from "react";

import { useOrg } from "@/hooks/useOrg";
import type { ReviewSubject, Verdict } from "@/lib/match-review";
import type { MatchConfidence } from "@/lib/match-confidence";
import { getMatchConfidence, listMyMatchVerdicts } from "@/lib/match-review.functions";

/** Recruiters, HR head, CBO and owners review matches; hiring managers are not asked. */
export function useCanReviewMatches(): boolean {
  const { roles, isOwner, isLoading } = useOrg();
  if (isLoading) return false;
  return (
    isOwner || roles.some((r) => r === "recruiter" || r === "hr_head" || r === "president_cbo")
  );
}

const verdictKey = (candidateId: string, subjectKind: ReviewSubject) =>
  `${candidateId}|${subjectKind}`;

/** My live thumbs on one role, keyed by candidate and kind of result. */
export function useMyVerdicts(requisitionId: string | null | undefined, enabled: boolean) {
  const list = useServerFn(listMyMatchVerdicts);
  const q = useQuery({
    queryKey: ["match_verdicts", requisitionId],
    queryFn: () => list({ data: { requisitionId: requisitionId! } }),
    enabled: Boolean(requisitionId) && enabled,
    staleTime: 30_000,
  });
  return useMemo(() => {
    const m = new Map<string, Verdict>();
    for (const r of q.data ?? []) {
      const k = verdictKey(r.candidateId, r.subjectKind);
      if (r.verdict && !m.has(k)) m.set(k, r.verdict);
    }
    return (candidateId: string, kind: ReviewSubject) =>
      m.get(verdictKey(candidateId, kind)) ?? null;
  }, [q.data]);
}

/** Confidence v1 for a role's candidates (plan §6), by candidate and kind of result. */
export function useMatchConfidence(
  requisitionId: string | null | undefined,
  candidateIds: string[],
) {
  const get = useServerFn(getMatchConfidence);
  const ids = useMemo(() => [...new Set(candidateIds)].sort().slice(0, 120), [candidateIds]);
  const q = useQuery({
    queryKey: ["match_confidence", requisitionId, ids],
    queryFn: () => get({ data: { requisitionId: requisitionId!, candidateIds: ids } }),
    enabled: Boolean(requisitionId) && ids.length > 0,
    staleTime: 60_000,
  });
  return useMemo(
    () =>
      (candidateId: string, kind: "pipeline_score" | "pool_rank"): MatchConfidence | null => {
        const c = q.data?.[candidateId];
        return (kind === "pipeline_score" ? c?.pipeline : c?.pool) ?? null;
      },
    [q.data],
  );
}
