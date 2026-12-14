/**
 * Permanently erasing candidates: applications, match scores, interviews,
 * evaluations, offers, assessments, verifications and social profiles (all
 * cascade), plus the stored CV files and every pre-onboarding document file
 * (ID, photo, payslips, letters, certificates) in the candidate's folder,
 * privacy-request exports, and the personal content of their privacy requests
 * (the request rows stay, without it, as proof they were handled). capture_events has a restrictive FK, so
 * its candidate link is cleared first. Storage deletions must actually happen
 * — a failed delete aborts instead of silently orphaning a CV. Callers check
 * who may erase; every id is org-scoped here.
 */
import { and, eq, inArray } from "drizzle-orm";

import {
  candidateCvVersions,
  candidates,
  captureEvents,
  dataPrincipalRequests,
  onboardingDocuments,
} from "@ats/db/server";
import { db } from "@ats/db/server";
import { emitSubjectsDeleted } from "@ats/kernel/server";
import { deleteObject, deletePrefix } from "@ats/storage/server";

export async function eraseCandidatesCore(
  orgId: string,
  candidateIds: string[],
): Promise<{ id: string; fullName: string }[]> {
  if (!candidateIds.length) return [];
  const found = await db
    .select({
      id: candidates.id,
      fullName: candidates.fullName,
      resumeFilePath: candidates.resumeFilePath,
    })
    .from(candidates)
    .where(and(inArray(candidates.id, candidateIds), eq(candidates.orgId, orgId)));
  if (!found.length) return [];
  // Records merged into an erased person are that same person: erase them too,
  // so no tombstone keeps their name, contacts or CV text (design §2.5).
  const tombstones = await db
    .select({
      id: candidates.id,
      fullName: candidates.fullName,
      resumeFilePath: candidates.resumeFilePath,
    })
    .from(candidates)
    .where(
      and(
        eq(candidates.orgId, orgId),
        inArray(
          candidates.mergedIntoId,
          found.map((r) => r.id),
        ),
      ),
    );
  for (const t of tombstones) if (!found.some((f) => f.id === t.id)) found.push(t);
  const ids = found.map((r) => r.id);
  // Every stored CV version's file goes first (delete-files-first, abort on failure).
  const versionFiles = await db
    .select({ filePath: candidateCvVersions.filePath })
    .from(candidateCvVersions)
    .where(
      and(eq(candidateCvVersions.orgId, orgId), inArray(candidateCvVersions.candidateId, ids)),
    );
  const paths = new Set(versionFiles.map((v) => v.filePath).filter((p): p is string => Boolean(p)));
  for (const f of found) if (f.resumeFilePath) paths.delete(f.resumeFilePath);
  // Pre-onboarding documents: every filed path, then the whole candidate folder
  // so nothing outlives its row (a ZIP's leftovers, a row already removed).
  const docFiles = await db
    .select({ filePath: onboardingDocuments.filePath })
    .from(onboardingDocuments)
    .where(
      and(eq(onboardingDocuments.orgId, orgId), inArray(onboardingDocuments.candidateId, ids)),
    );
  for (const d of docFiles) if (d.filePath) paths.add(d.filePath);
  for (const p of paths) await deleteObject(p);
  for (const id of ids) {
    await deletePrefix(`${orgId}/onboarding/${id}/`);
    // Privacy-request exports and proof uploads, and anything else in the
    // candidate's own folder (screening-call audio sits beside the CV).
    await deletePrefix(`${orgId}/privacy/${id}/`);
    await deletePrefix(`${orgId}/${id}/`);
  }
  // Privacy requests outlive the person as proof they were handled (3 years),
  // but keep no personal content: the details and answer go now.
  await db
    .update(dataPrincipalRequests)
    .set({ details: null, answer: null, exportPath: null })
    .where(
      and(eq(dataPrincipalRequests.orgId, orgId), inArray(dataPrincipalRequests.candidateId, ids)),
    );
  await db
    .update(captureEvents)
    .set({ candidateId: null })
    .where(inArray(captureEvents.candidateId, ids));
  for (const file of found) {
    if (file.resumeFilePath) await deleteObject(file.resumeFilePath);
  }
  await db.delete(candidates).where(and(inArray(candidates.id, ids), eq(candidates.orgId, orgId)));
  // The delete has committed; announce the erasure (map §5 subjects.deleted) to
  // the subscribers registered in the composition root — the agents runtime's
  // stale-request sweep until Phase 7. The payload names the candidates so a
  // subscriber can cascade the erasure into its own records (AGENTS.md
  // training-data invariant) without re-querying the gone rows. A subscriber
  // that throws never fails the erase.
  await emitSubjectsDeleted(
    orgId,
    found.map(({ id, fullName }) => ({ id, fullName })),
  );
  return found.map(({ id, fullName }) => ({ id, fullName }));
}
