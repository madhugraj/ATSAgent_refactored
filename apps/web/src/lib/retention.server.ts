/**
 * Retention and automatic deletion (docs/security/dpdp-rights-retention.md,
 * Part B): DPDP s.8(7), GDPR Art. 5(1)(e), to the strictest of them.
 *
 *  - Platform defaults per data class; an organisation may set any period
 *    between the class floor and ceiling (never beyond the ceiling).
 *  - On for every organisation, no opt-out. Each organisation first gets a
 *    30-day preview (`retention_preview_ends_at`); an owner may pause for at
 *    most 30 days with a reason, and it resumes on its own.
 *  - Never deleted: a candidate with an open application, an open privacy
 *    request, or a legal hold (at most 12 months, renewable with a reason).
 *  - Talent pool only with the candidate's own opt-in (consent_events), kept
 *    12 months from their last grant or renewal; re-consent is asked 30 days
 *    before and only the candidate can give it.
 *  - Whole people go through eraseCandidatesCore (files and folders too);
 *    partial classes delete their rows and files. Every run is logged and
 *    audited; a failed delete stops that person, never orphans files.
 *
 * Runs in the cron (/api/public/retention-purge) under system scope; every
 * query names its organisation. Server-only.
 */
import { createHash, randomBytes } from "node:crypto";

import { and, eq, sql } from "drizzle-orm";

import {
  candidates,
  dataPrincipalRequests,
  db,
  organizations,
  privacyRequestLinks,
  RETENTION_CLASSES,
  retentionPolicies,
  retentionRuns,
  type RetentionClass,
} from "@ats/db/server";
import { writeAudit } from "@ats/audit/server";
import { log } from "@ats/observability/server";
import { deleteObject } from "@ats/storage/server";

const DAY = 86_400_000;

export const RETENTION_DEFAULTS: Record<RetentionClass, number> = {
  rejected: 180,
  inactive: 180,
  talent_pool: 365,
  onboarding_non_joiner: 30,
  call_media: 90,
  candidate_mail: 180,
  privacy_exports: 7,
};
export const RETENTION_FLOOR: Record<RetentionClass, number> = {
  rejected: 7,
  inactive: 7,
  talent_pool: 0,
  onboarding_non_joiner: 7,
  call_media: 7,
  candidate_mail: 7,
  privacy_exports: 0,
};
export const RETENTION_CEILING: Record<RetentionClass, number> = {
  rejected: 365,
  inactive: 365,
  talent_pool: 730,
  onboarding_non_joiner: 365,
  call_media: 365,
  candidate_mail: 365,
  privacy_exports: 7,
};
export const RETENTION_LABEL: Record<RetentionClass, string> = {
  rejected: "Rejected or withdrawn candidates, after the decision",
  inactive: "Candidates with no open application, after their last activity",
  talent_pool: "Talent pool (candidate's own opt-in), after their last consent",
  onboarding_non_joiner: "Onboarding documents of people who did not join, after the offer closed",
  call_media: "Call recordings and transcripts, after the round",
  candidate_mail: "Mail to and from candidates",
  privacy_exports: "Data exports for access requests",
};

/** Legal holds and pauses are bounded. */
export const LEGAL_HOLD_MAX_DAYS = 366;
export const PAUSE_MAX_DAYS = 30;
export const PREVIEW_DAYS = 30;
export const RECONSENT_NOTICE_DAYS = 30;
/** At most this many whole people erased per organisation per run. */
export const BATCH = 500;

/** Stages after which an application is closed. */
const CLOSED = `('hired','joined','rejected','withdrawn','offer_declined','no_show')`;
const REJECTED = `('rejected','withdrawn','offer_declined','no_show')`;
const JOINED = `('hired','joined')`;

export class RetentionError extends Error {}

/* -------------------------------------------------------------- settings */

export async function retentionPolicy(orgId: string): Promise<Record<RetentionClass, number>> {
  const rows = await db
    .select({ c: retentionPolicies.dataClass, d: retentionPolicies.days })
    .from(retentionPolicies)
    .where(eq(retentionPolicies.orgId, orgId));
  const out = { ...RETENTION_DEFAULTS };
  for (const r of rows)
    if (r.c in out)
      out[r.c] = Math.min(Math.max(r.d, RETENTION_FLOOR[r.c]), RETENTION_CEILING[r.c]);
  return out;
}

export async function setRetentionDays(input: {
  orgId: string;
  actorUserId: string;
  dataClass: RetentionClass;
  days: number;
}): Promise<void> {
  if (!RETENTION_CLASSES.includes(input.dataClass)) throw new RetentionError("Unknown data class.");
  const days = Math.round(input.days);
  const lo = RETENTION_FLOOR[input.dataClass];
  const hi = RETENTION_CEILING[input.dataClass];
  if (days < lo || days > hi)
    throw new RetentionError(`${RETENTION_LABEL[input.dataClass]}: ${lo} to ${hi} days.`);
  await db
    .insert(retentionPolicies)
    .values({ orgId: input.orgId, dataClass: input.dataClass, days, updatedBy: input.actorUserId })
    .onConflictDoUpdate({
      target: [retentionPolicies.orgId, retentionPolicies.dataClass],
      set: { days, updatedBy: input.actorUserId, updatedAt: new Date() },
    });
  await writeAudit({
    actor: `user:${input.actorUserId}`,
    actorUserId: input.actorUserId,
    orgId: input.orgId,
    action: "retention.policy_changed",
    entityType: "retention_policy",
    entityId: input.orgId,
    detail: { dataClass: input.dataClass, days },
  });
}

export async function pauseRetention(input: {
  orgId: string;
  actorUserId: string;
  days: number;
  reason: string;
}): Promise<{ until: string }> {
  const days = Math.round(input.days);
  if (days < 1 || days > PAUSE_MAX_DAYS)
    throw new RetentionError(`Deletion can be paused for 1 to ${PAUSE_MAX_DAYS} days.`);
  const reason = input.reason.trim().slice(0, 500);
  if (reason.length < 10) throw new RetentionError("Say why deletion is paused.");
  const until = new Date(Date.now() + days * DAY);
  await db
    .update(organizations)
    .set({ retentionPausedUntil: until, retentionPauseReason: reason })
    .where(eq(organizations.id, input.orgId));
  await writeAudit({
    actor: `user:${input.actorUserId}`,
    actorUserId: input.actorUserId,
    orgId: input.orgId,
    action: "retention.paused",
    entityType: "organization",
    entityId: input.orgId,
    detail: { until: until.toISOString(), reason },
  });
  return { until: until.toISOString() };
}

export async function resumeRetention(input: { orgId: string; actorUserId: string }) {
  await db
    .update(organizations)
    .set({ retentionPausedUntil: null, retentionPauseReason: null })
    .where(eq(organizations.id, input.orgId));
  await writeAudit({
    actor: `user:${input.actorUserId}`,
    actorUserId: input.actorUserId,
    orgId: input.orgId,
    action: "retention.resumed",
    entityType: "organization",
    entityId: input.orgId,
    detail: {},
  });
}

/** Legal hold: the only lasting exemption; a reason and an expiry ≤ 12 months, renewable. */
export async function setLegalHold(input: {
  orgId: string;
  actorUserId: string;
  candidateId: string;
  until: Date | null;
  reason: string;
}): Promise<void> {
  const [c] = await db
    .select({ id: candidates.id, hold: candidates.legalHoldUntil })
    .from(candidates)
    .where(and(eq(candidates.id, input.candidateId), eq(candidates.orgId, input.orgId)))
    .limit(1);
  if (!c) throw new RetentionError("Candidate not found.");
  if (input.until) {
    const ms = input.until.getTime() - Date.now();
    if (ms <= 0 || ms > LEGAL_HOLD_MAX_DAYS * DAY)
      throw new RetentionError(
        "A legal hold ends within 12 months; renew it when it nears its end.",
      );
    const reason = input.reason.trim().slice(0, 500);
    if (reason.length < 10) throw new RetentionError("Say why the data must be held.");
    await db
      .update(candidates)
      .set({ legalHoldUntil: input.until, legalHoldReason: reason })
      .where(and(eq(candidates.id, c.id), eq(candidates.orgId, input.orgId)));
  } else {
    await db
      .update(candidates)
      .set({ legalHoldUntil: null, legalHoldReason: null })
      .where(and(eq(candidates.id, c.id), eq(candidates.orgId, input.orgId)));
  }
  await writeAudit({
    actor: `user:${input.actorUserId}`,
    actorUserId: input.actorUserId,
    orgId: input.orgId,
    action: input.until
      ? c.hold
        ? "retention.hold_renewed"
        : "retention.hold_set"
      : "retention.hold_released",
    entityType: "candidate",
    entityId: c.id,
    detail: { until: input.until?.toISOString() ?? null },
  });
}

export async function retentionStatus(orgId: string) {
  const [o] = await db
    .select({
      pausedUntil: organizations.retentionPausedUntil,
      pauseReason: organizations.retentionPauseReason,
      previewEndsAt: organizations.retentionPreviewEndsAt,
    })
    .from(organizations)
    .where(eq(organizations.id, orgId))
    .limit(1);
  const policy = await retentionPolicy(orgId);
  const lastRuns = await db
    .select()
    .from(retentionRuns)
    .where(eq(retentionRuns.orgId, orgId))
    .orderBy(sql`${retentionRuns.ranAt} desc`)
    .limit(5);
  const now = Date.now();
  return {
    classes: RETENTION_CLASSES.map((c) => ({
      dataClass: c,
      label: RETENTION_LABEL[c],
      days: policy[c],
      defaultDays: RETENTION_DEFAULTS[c],
      floor: RETENTION_FLOOR[c],
      ceiling: RETENTION_CEILING[c],
    })),
    pausedUntil:
      o?.pausedUntil && o.pausedUntil.getTime() > now ? o.pausedUntil.toISOString() : null,
    pauseReason: o?.pauseReason ?? null,
    previewEndsAt:
      o?.previewEndsAt && o.previewEndsAt.getTime() > now ? o.previewEndsAt.toISOString() : null,
    preview: await selectDue(orgId, policy).then(countsOf),
    lastRuns: lastRuns.map((r) => ({
      ranAt: r.ranAt.toISOString(),
      dryRun: r.dryRun,
      counts: r.counts,
      errors: r.errors ?? [],
    })),
  };
}

/* --------------------------------------------------------- what is due */

type Due = {
  /** Whole people to erase, by reason. */
  people: { id: string; why: "rejected" | "joined" | "inactive" | "talent_pool" }[];
  onboardingApps: string[];
  callRuns: { id: string; audioPath: string | null }[];
  calls: string[];
  interviewTranscripts: string[];
  aiInterviewTranscripts: string[];
  inbox: string[];
  outbox: string[];
  exports: { id: string; path: string }[];
};

function countsOf(d: Due): Record<string, number> {
  const by = (w: string) => d.people.filter((p) => p.why === w).length;
  return {
    rejected: by("rejected"),
    joined_handed_off: by("joined"),
    inactive: by("inactive"),
    talent_pool_expired: by("talent_pool"),
    onboarding_non_joiner: d.onboardingApps.length,
    call_media:
      d.callRuns.length +
      d.calls.length +
      d.interviewTranscripts.length +
      d.aiInterviewTranscripts.length,
    candidate_mail: d.inbox.length + d.outbox.length,
    privacy_exports: d.exports.length,
  };
}

const rowsOf = async <T>(q: ReturnType<typeof sql>) => (await db.execute(q)) as unknown as T[];

/** People nothing may delete: open application, open request, live legal hold. */
const protectedPerson = (alias: string) =>
  sql.raw(`(
  (${alias}.legal_hold_until is not null and ${alias}.legal_hold_until > now())
  or exists (select 1 from applications a where a.candidate_id = ${alias}.id and a.org_id = ${alias}.org_id and a.stage not in ${CLOSED})
  or exists (select 1 from data_principal_requests r where r.candidate_id = ${alias}.id and r.org_id = ${alias}.org_id and r.status in ('received','verifying','in_progress'))
)`);

/** Opted in to the talent pool: the latest talent_pool event is a grant or renewal. */
const poolConsent = (alias: string) =>
  sql.raw(`(
  select e.action, e.at from consent_events e
  where e.org_id = ${alias}.org_id and e.candidate_id = ${alias}.id and e.purpose = 'talent_pool'
  order by e.at desc limit 1
)`);

export async function selectDue(orgId: string, p: Record<RetentionClass, number>): Promise<Due> {
  const days = (c: RetentionClass) => sql`make_interval(days => ${p[c]})`;
  const inPool = sql`exists (select 1 from ${poolConsent("c")} pc where pc.action in ('granted','renewed') and pc.at > now() - ${days("talent_pool")})`;

  const people: Due["people"] = [];
  const add = (rows: { id: string }[], why: Due["people"][number]["why"]) => {
    for (const r of rows) if (!people.some((x) => x.id === r.id)) people.push({ id: r.id, why });
  };

  // Talent pool expired: consent older than the period (and not renewed).
  add(
    await rowsOf<{ id: string }>(sql`
      select c.id from candidates c
      where c.org_id = ${orgId} and not ${protectedPerson("c")}
        and exists (select 1 from ${poolConsent("c")} pc
          where pc.action in ('granted','renewed') and pc.at <= now() - ${days("talent_pool")})
      limit ${BATCH}`),
    "talent_pool",
  );
  // Rejected / withdrawn, every application closed that way, past the period.
  add(
    await rowsOf<{ id: string }>(sql`
      select c.id from candidates c
      where c.org_id = ${orgId} and not ${protectedPerson("c")} and not ${inPool}
        and exists (select 1 from applications a where a.candidate_id = c.id and a.org_id = c.org_id)
        and not exists (select 1 from applications a where a.candidate_id = c.id and a.org_id = c.org_id
          and a.stage not in ${sql.raw(REJECTED)})
        and (select max(a.last_activity_at) from applications a
          where a.candidate_id = c.id and a.org_id = c.org_id) <= now() - ${days("rejected")}
      limit ${BATCH}`),
    "rejected",
  );
  // Joined: handed to the employer's HR system; not kept as employee records.
  add(
    await rowsOf<{ id: string }>(sql`
      select c.id from candidates c
      where c.org_id = ${orgId} and not ${protectedPerson("c")} and not ${inPool}
        and exists (select 1 from applications a where a.candidate_id = c.id and a.org_id = c.org_id
          and a.stage in ${sql.raw(JOINED)})
        and (select max(a.last_activity_at) from applications a
          where a.candidate_id = c.id and a.org_id = c.org_id) <= now() - ${days("onboarding_non_joiner")}
      limit ${BATCH}`),
    "joined",
  );
  // Inactive: no application at all, no activity for the period.
  add(
    await rowsOf<{ id: string }>(sql`
      select c.id from candidates c
      where c.org_id = ${orgId} and not ${protectedPerson("c")} and not ${inPool}
        and not exists (select 1 from applications a where a.candidate_id = c.id and a.org_id = c.org_id)
        and greatest(
          c.last_activity_at,
          coalesce((select max(m.received_at) from inbox_messages m
            where m.candidate_id = c.id and m.org_id = c.org_id), c.last_activity_at),
          coalesce((select max(e.at) from consent_events e
            where e.candidate_id = c.id and e.org_id = c.org_id and e.action <> 'withdrawn'), c.last_activity_at)
        ) <= now() - ${days("inactive")}
      limit ${BATCH}`),
    "inactive",
  );
  const gone = new Set(people.slice(0, BATCH).map((x) => x.id));

  const onboardingApps = (
    await rowsOf<{ id: string }>(sql`
      select distinct a.id from applications a
      where a.org_id = ${orgId} and a.stage in ${sql.raw(REJECTED)}
        and a.last_activity_at <= now() - ${days("onboarding_non_joiner")}
        and (exists (select 1 from onboarding_documents d where d.application_id = a.id and d.org_id = a.org_id)
          or exists (select 1 from onboarding_declarations d where d.application_id = a.id and d.org_id = a.org_id))
        and not exists (select 1 from candidates c where c.id = a.candidate_id and ${protectedPerson("c")})`)
  ).map((r) => r.id);

  const callRuns = await rowsOf<{ id: string; audioPath: string | null }>(sql`
    select s.id, s.audio_path as "audioPath" from screening_runs s
    where s.org_id = ${orgId} and s.created_at <= now() - ${days("call_media")}
      and (s.audio_path is not null or s.transcript is not null)
      and not exists (select 1 from candidates c where c.id = s.candidate_id and c.legal_hold_until > now())`);
  const calls = (
    await rowsOf<{ id: string }>(sql`
      select s.id from screening_calls s
      where s.org_id = ${orgId} and coalesce(s.ended_at, s.created_at) <= now() - ${days("call_media")}
        and s.transcript is not null
        and not exists (select 1 from candidates c where c.id = s.candidate_id and c.legal_hold_until > now())`)
  ).map((r) => r.id);
  const interviewTranscripts = (
    await rowsOf<{ id: string }>(sql`
      select t.id from interview_transcripts t
      where t.org_id = ${orgId} and t.fetched_at <= now() - ${days("call_media")}`)
  ).map((r) => r.id);
  const aiInterviewTranscripts = (
    await rowsOf<{ id: string }>(sql`
      select i.id from ai_interviews i
      where i.org_id = ${orgId} and coalesce(i.completed_at, i.scheduled_at, i.created_at) <= now() - ${days("call_media")}
        and (i.transcription is not null or i.transcription_detail is not null)`)
  ).map((r) => r.id);
  const inbox = (
    await rowsOf<{ id: string }>(sql`
      select m.id from inbox_messages m
      where m.org_id = ${orgId} and m.candidate_id is not null
        and m.received_at <= now() - ${days("candidate_mail")}
        and not exists (select 1 from candidates c where c.id = m.candidate_id and c.legal_hold_until > now())`)
  ).map((r) => r.id);
  const outbox = (
    await rowsOf<{ id: string }>(sql`
      select o.id from email_outbox o
      where o.org_id = ${orgId} and o.status in ('sent','failed','suppressed')
        and o.created_at <= now() - ${days("candidate_mail")}`)
  ).map((r) => r.id);
  const exports = await rowsOf<{ id: string; path: string }>(sql`
    select r.id, r.export_path as path from data_principal_requests r
    where r.org_id = ${orgId} and r.export_path is not null
      and r.answered_at <= now() - ${days("privacy_exports")}`);

  return {
    people: people.filter((x) => gone.has(x.id)),
    onboardingApps,
    callRuns,
    calls,
    interviewTranscripts,
    aiInterviewTranscripts,
    inbox,
    outbox,
    exports,
  };
}

/* -------------------------------------------------------------- the run */

export type RunResult = { dryRun: boolean; counts: Record<string, number>; errors: string[] };

/** One organisation's run. Dry while in its first preview or paused. */
export async function runRetention(
  orgId: string,
  opts: { force?: "dry" } = {},
): Promise<RunResult> {
  const [o] = await db
    .select({
      pausedUntil: organizations.retentionPausedUntil,
      previewEndsAt: organizations.retentionPreviewEndsAt,
    })
    .from(organizations)
    .where(eq(organizations.id, orgId))
    .limit(1);
  if (!o) throw new RetentionError("Organisation not found.");
  const now = Date.now();
  // A pause past its end resumes on its own.
  if (o.pausedUntil && o.pausedUntil.getTime() <= now)
    await db
      .update(organizations)
      .set({ retentionPausedUntil: null, retentionPauseReason: null })
      .where(eq(organizations.id, orgId));
  if (!o.previewEndsAt)
    await db
      .update(organizations)
      .set({ retentionPreviewEndsAt: new Date(now + PREVIEW_DAYS * DAY) })
      .where(eq(organizations.id, orgId));
  const dryRun =
    opts.force === "dry" ||
    !o.previewEndsAt ||
    o.previewEndsAt.getTime() > now ||
    Boolean(o.pausedUntil && o.pausedUntil.getTime() > now);

  const policy = await retentionPolicy(orgId);
  const due = await selectDue(orgId, policy);
  const counts = countsOf(due);
  const errors: string[] = [];

  if (!dryRun) {
    const { eraseCandidatesCore } = await import("@ats/candidates/server");
    for (const p of due.people) {
      try {
        await eraseCandidatesCore(orgId, [p.id]);
      } catch (e) {
        errors.push(`person ${hashId(p.id)}: ${(e as Error).message.slice(0, 120)}`);
      }
    }
    for (const appId of due.onboardingApps) {
      try {
        const files = await rowsOf<{ path: string | null }>(sql`
          select file_path as path from onboarding_documents where org_id = ${orgId} and application_id = ${appId}`);
        for (const f of files) if (f.path) await deleteObject(f.path);
        await db.execute(
          sql`delete from onboarding_documents where org_id = ${orgId} and application_id = ${appId}`,
        );
        await db.execute(
          sql`delete from onboarding_declarations where org_id = ${orgId} and application_id = ${appId}`,
        );
      } catch (e) {
        errors.push(`onboarding ${hashId(appId)}: ${(e as Error).message.slice(0, 120)}`);
      }
    }
    for (const r of due.callRuns) {
      try {
        if (r.audioPath) await deleteObject(r.audioPath);
        await db.execute(
          sql`update screening_runs set audio_path = null, transcript = null where org_id = ${orgId} and id = ${r.id}`,
        );
      } catch (e) {
        errors.push(`call ${hashId(r.id)}: ${(e as Error).message.slice(0, 120)}`);
      }
    }
    if (due.calls.length)
      await db.execute(sql`update screening_calls set transcript = null
        where org_id = ${orgId} and id in ${sql.raw(`(${due.calls.map((i) => `'${uuid(i)}'`).join(",")})`)}`);
    if (due.interviewTranscripts.length)
      await db.execute(sql`delete from interview_transcripts
        where org_id = ${orgId} and id in ${sql.raw(`(${due.interviewTranscripts.map((i) => `'${uuid(i)}'`).join(",")})`)}`);
    if (due.aiInterviewTranscripts.length)
      await db.execute(sql`update ai_interviews set transcription = null, transcription_detail = null
        where org_id = ${orgId} and id in ${sql.raw(`(${due.aiInterviewTranscripts.map((i) => `'${uuid(i)}'`).join(",")})`)}`);
    if (due.inbox.length)
      await db.execute(sql`delete from inbox_messages
        where org_id = ${orgId} and id in ${sql.raw(`(${due.inbox.map((i) => `'${uuid(i)}'`).join(",")})`)}`);
    if (due.outbox.length)
      await db.execute(sql`delete from email_outbox
        where org_id = ${orgId} and id in ${sql.raw(`(${due.outbox.map((i) => `'${uuid(i)}'`).join(",")})`)}`);
    for (const x of due.exports) {
      try {
        await deleteObject(x.path);
        await db
          .update(dataPrincipalRequests)
          .set({ exportPath: null })
          .where(and(eq(dataPrincipalRequests.orgId, orgId), eq(dataPrincipalRequests.id, x.id)));
      } catch (e) {
        errors.push(`export ${hashId(x.id)}: ${(e as Error).message.slice(0, 120)}`);
      }
    }
  }

  await db
    .insert(retentionRuns)
    .values({ orgId, dryRun, counts, errors: errors.length ? errors : null });
  await writeAudit({
    actor: "system:retention",
    orgId,
    action: dryRun ? "retention.preview" : "retention.purge",
    entityType: "organization",
    entityId: orgId,
    detail: { counts, errors: errors.length, people: due.people.map((p) => hashId(p.id)) },
  });
  if (!dryRun) await askTalentPoolReconsent(orgId, policy.talent_pool);
  else await noticeOwnersOfPreview(orgId, o.previewEndsAt, counts);
  return { dryRun, counts, errors };
}

/**
 * Owners hear about automatic deletion when the preview starts and 7 days
 * before it ends, with what would be removed — once each.
 */
async function noticeOwnersOfPreview(
  orgId: string,
  previewEndsAt: Date | null,
  counts: Record<string, number>,
): Promise<void> {
  if (!previewEndsAt || previewEndsAt.getTime() <= Date.now()) return;
  const ending = previewEndsAt.getTime() - Date.now() <= 7 * DAY;
  const action = ending ? "retention.preview_ending_notice" : "retention.preview_notice";
  const [already] = await rowsOf<{ n: number }>(sql`
    select count(*)::int n from audit_log where org_id = ${orgId} and action = ${action}`);
  if ((already?.n ?? 0) > 0) return;
  const owners = await rowsOf<{ email: string }>(sql`
    select email from org_members where org_id = ${orgId} and is_owner and status = 'active'`);
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  const { sendTemplateEmail } = await import("@ats/comms/server");
  const site = (process.env["PUBLIC_SITE_URL"] ?? "https://atsiq.yavar.ai").replace(/\/$/, "");
  const when = previewEndsAt.toLocaleDateString("en-GB", { dateStyle: "long", timeZone: "UTC" });
  for (const o of owners)
    await sendTemplateEmail("privacy_notice", o.email, {
      orgId,
      templateData: {
        subject: ending
          ? `Automatic deletion of expired candidate data starts on ${when}`
          : "Automatic deletion of expired candidate data: preview",
        heading: ending ? "Automatic deletion starts soon" : "Automatic deletion: preview",
        body: `To meet data-protection law, candidate personal data is deleted automatically once its retention period ends. Deletion starts on ${when}; until then nothing is deleted.\n\nToday ${total} item(s) would be removed. See the list, shorten periods or place legal holds under Organisation → Privacy.`,
        buttonLabel: "Review retention",
        buttonUrl: `${site}/organisation?tab=privacy`,
      },
    }).catch((e: unknown) =>
      log.warn("retention.notice_failed", { org_id: orgId, error: e as Error }),
    );
  await writeAudit({
    actor: "system:retention",
    orgId,
    action,
    entityType: "organization",
    entityId: orgId,
    detail: { owners: owners.length, total },
  });
}

const hashId = (id: string) => createHash("sha256").update(id).digest("hex").slice(0, 12);
const uuid = (id: string) => {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new RetentionError("bad id");
  return id;
};

/**
 * 30 days before a talent-pool consent ends, ask the candidate once whether
 * to stay. Only their own click renews it.
 */
async function askTalentPoolReconsent(orgId: string, poolDays: number): Promise<number> {
  const due = await rowsOf<{ id: string; email: string; name: string }>(sql`
    select c.id, c.email, c.full_name as name from candidates c
    where c.org_id = ${orgId} and c.email is not null
      and exists (select 1 from ${poolConsent("c")} pc where pc.action in ('granted','renewed')
        and pc.at <= now() - make_interval(days => ${Math.max(poolDays - RECONSENT_NOTICE_DAYS, 0)})
        and pc.at > now() - make_interval(days => ${poolDays}))
      and not exists (select 1 from audit_log l where l.org_id = c.org_id and l.entity_id = c.id
        and l.action = 'consent.reconsent_asked' and l.created_at > now() - interval '60 days')
    limit 200`);
  if (!due.length) return 0;
  const { sendTemplateEmail, privacyFooterFor } = await import("@ats/comms/server");
  const [org] = await db
    .select({ name: organizations.name })
    .from(organizations)
    .where(eq(organizations.id, orgId))
    .limit(1);
  const site = (process.env["PUBLIC_SITE_URL"] ?? "https://atsiq.yavar.ai").replace(/\/$/, "");
  let sent = 0;
  for (const c of due) {
    const token = randomBytes(24).toString("base64url");
    await db.insert(privacyRequestLinks).values({
      orgId,
      candidateId: c.id,
      tokenHash: createHash("sha256").update(token).digest("hex"),
      purpose: "request",
      expiresAt: new Date(Date.now() + RECONSENT_NOTICE_DAYS * DAY),
    });
    try {
      await sendTemplateEmail("privacy_notice", c.email, {
        orgId,
        privacy: await privacyFooterFor({ orgId, toEmail: c.email }),
        templateData: {
          orgName: org?.name,
          candidateName: c.name.split(/\s+/)[0],
          subject: `${org?.name ?? "We"}: keep your profile for future roles?`,
          heading: "Shall we keep your profile?",
          body: `You asked ${org?.name ?? "us"} to keep your profile for suitable roles. That ends in ${RECONSENT_NOTICE_DAYS} days.\n\nIf you would like us to keep it for another 12 months, tick "Keep my profile" on your privacy page. If you do nothing, we will delete your data when the period ends.`,
          buttonLabel: "Choose",
          buttonUrl: `${site}/privacy-request/${token}`,
        },
      });
      await writeAudit({
        actor: "system:retention",
        orgId,
        action: "consent.reconsent_asked",
        entityType: "candidate",
        entityId: c.id,
        detail: {},
      });
      sent++;
    } catch (e) {
      log.warn("retention.reconsent_mail_failed", { org_id: orgId, error: e as Error });
    }
  }
  return sent;
}

/** The cron: every active organisation, one at a time, each in its own scope. */
export async function runRetentionForAll(): Promise<{ orgs: number; failed: number }> {
  const orgs = await db.select({ id: organizations.id }).from(organizations);
  const { withOrg } = await import("@ats/db/server");
  let failed = 0;
  for (const o of orgs) {
    try {
      await withOrg(o.id, () => runRetention(o.id));
    } catch (e) {
      failed++;
      log.error("retention.run_failed", { org_id: o.id, error: e as Error });
      await db
        .insert(retentionRuns)
        .values({
          orgId: o.id,
          dryRun: true,
          counts: {},
          errors: [(e as Error).message.slice(0, 200)],
        })
        .catch(() => undefined);
    }
  }
  return { orgs: orgs.length, failed };
}
