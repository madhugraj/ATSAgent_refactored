/**
 * Organisation side of candidate privacy (docs/security/dpdp-rights-retention.md):
 * the request queue and its answers, privacy settings, retention settings,
 * pauses and legal holds. Reading is for members; acting on requests is for
 * the HR head (owners always pass); settings, pauses and periods are for
 * owners. Every change is audited in the server cores.
 */
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

import { assertRole, requireOrg, requireOrgOwner } from "./auth.middleware";

const HANDLERS = ["hr_head"] as const;
const handlerMsg = "Privacy requests are handled by the HR head or an owner.";

const kind = z.enum([
  "access",
  "correction",
  "erasure",
  "grievance",
  "nomination",
  "withdraw_consent",
]);

export const getPrivacyOverview = createServerFn({ method: "GET" })
  .middleware([requireOrg])
  .handler(async ({ context }) => {
    await assertRole(context.userId, context.orgId, [...HANDLERS], handlerMsg);
    const p = await import("./privacy.server");
    const r = await import("./retention.server");
    return {
      settings: await p.privacySettings(context.orgId),
      requests: await p.listRequests(context.orgId),
      clock: await p.requestClockSummary(context.orgId),
      retention: await r.retentionStatus(context.orgId),
      refusalReasons: Object.entries(p.REFUSAL_REASONS).map(([key, label]) => ({ key, label })),
      kinds: Object.entries(p.REQUEST_KIND_LABEL).map(([key, label]) => ({ key, label })),
    };
  });

export const getPrivacyRequest = createServerFn({ method: "GET" })
  .middleware([requireOrg])
  .validator((d: unknown) => z.object({ id: z.string().uuid() }).parse(d))
  .handler(async ({ data, context }) => {
    await assertRole(context.userId, context.orgId, [...HANDLERS], handlerMsg);
    const { requestDetail } = await import("./privacy.server");
    return requestDetail(context.orgId, data.id);
  });

export const actOnPrivacyRequest = createServerFn({ method: "POST" })
  .middleware([requireOrg])
  .validator((d: unknown) =>
    z
      .discriminatedUnion("action", [
        z.object({ action: z.literal("acknowledge"), id: z.string().uuid() }),
        z.object({
          action: z.literal("proof"),
          id: z.string().uuid(),
          message: z.string().min(10).max(2000),
        }),
        z.object({
          action: z.literal("extend"),
          id: z.string().uuid(),
          days: z.number().int().min(1).max(30),
          reason: z.string().min(10).max(1000),
        }),
        z.object({
          action: z.literal("refuse"),
          id: z.string().uuid(),
          reason: z.enum([
            "legal_duty",
            "legal_hold",
            "identity",
            "not_ours",
            "manifestly_unfounded",
          ]),
          note: z.string().min(10).max(2000),
        }),
        z.object({
          action: z.literal("answer"),
          id: z.string().uuid(),
          text: z.string().max(4000),
          kept: z.string().max(2000).optional(),
          value: z.string().max(300).optional(),
        }),
      ])
      .parse(d),
  )
  .handler(async ({ data, context }) => {
    await assertRole(context.userId, context.orgId, [...HANDLERS], handlerMsg);
    const p = await import("./privacy.server");
    const base = { orgId: context.orgId, actorUserId: context.userId, id: data.id };
    try {
      switch (data.action) {
        case "acknowledge":
          await p.acknowledgeRequest(base);
          break;
        case "proof":
          await p.askForProof({ ...base, message: data.message });
          break;
        case "extend":
          await p.extendRequest({ ...base, days: data.days, reason: data.reason });
          break;
        case "refuse":
          await p.refuseRequest({ ...base, reason: data.reason, note: data.note });
          break;
        case "answer":
          await p.answerRequest({
            ...base,
            text: data.text,
            ...(data.kept !== undefined ? { kept: data.kept } : {}),
            ...(data.value !== undefined ? { value: data.value } : {}),
          });
          break;
      }
      return { ok: true as const };
    } catch (e) {
      if (e instanceof p.PrivacyError) return { ok: false as const, error: e.message };
      throw e;
    }
  });

export const logPrivacyRequest = createServerFn({ method: "POST" })
  .middleware([requireOrg])
  .validator((d: unknown) =>
    z
      .object({
        candidateId: z.string().uuid(),
        kind,
        text: z.string().max(4000).optional(),
        field: z.string().max(40).optional(),
        value: z.string().max(300).optional(),
      })
      .parse(d),
  )
  .handler(async ({ data, context }) => {
    await assertRole(context.userId, context.orgId, [...HANDLERS], handlerMsg);
    const p = await import("./privacy.server");
    try {
      const r = await p.logRequest({
        orgId: context.orgId,
        actorUserId: context.userId,
        candidateId: data.candidateId,
        kind: data.kind,
        details: {
          ...(data.text ? { text: data.text } : {}),
          ...(data.field ? { field: data.field as never } : {}),
          ...(data.value ? { value: data.value } : {}),
        },
      });
      return { ok: true as const, reference: r.reference };
    } catch (e) {
      if (e instanceof p.PrivacyError) return { ok: false as const, error: e.message };
      throw e;
    }
  });

export const savePrivacySettings = createServerFn({ method: "POST" })
  .middleware([requireOrgOwner])
  .validator((d: unknown) =>
    z
      .object({
        responseDays: z.number().int().min(7).max(30),
        grievanceContact: z
          .object({
            name: z.string().max(120).optional(),
            email: z.string().max(200).optional(),
            phone: z.string().max(40).optional(),
          })
          .nullable(),
      })
      .parse(d),
  )
  .handler(async ({ data, context }) => {
    const { setPrivacySettings } = await import("./privacy.server");
    await setPrivacySettings({
      orgId: context.orgId,
      actorUserId: context.userId,
      responseDays: data.responseDays,
      grievanceContact: data.grievanceContact
        ? {
            ...(data.grievanceContact.name ? { name: data.grievanceContact.name } : {}),
            ...(data.grievanceContact.email ? { email: data.grievanceContact.email } : {}),
            ...(data.grievanceContact.phone ? { phone: data.grievanceContact.phone } : {}),
          }
        : null,
    });
    return { ok: true as const };
  });

export const changeRetention = createServerFn({ method: "POST" })
  .middleware([requireOrgOwner])
  .validator((d: unknown) =>
    z
      .discriminatedUnion("action", [
        z.object({
          action: z.literal("days"),
          dataClass: z.enum([
            "rejected",
            "inactive",
            "talent_pool",
            "onboarding_non_joiner",
            "call_media",
            "candidate_mail",
            "privacy_exports",
          ]),
          days: z.number().int().min(0).max(730),
        }),
        z.object({
          action: z.literal("pause"),
          days: z.number().int().min(1).max(30),
          reason: z.string().min(10).max(500),
        }),
        z.object({ action: z.literal("resume") }),
      ])
      .parse(d),
  )
  .handler(async ({ data, context }) => {
    const r = await import("./retention.server");
    const actor = { orgId: context.orgId, actorUserId: context.userId };
    try {
      if (data.action === "days")
        await r.setRetentionDays({ ...actor, dataClass: data.dataClass, days: data.days });
      else if (data.action === "pause")
        await r.pauseRetention({ ...actor, days: data.days, reason: data.reason });
      else await r.resumeRetention(actor);
      return { ok: true as const };
    } catch (e) {
      if (e instanceof r.RetentionError) return { ok: false as const, error: e.message };
      throw e;
    }
  });

export const getLegalHold = createServerFn({ method: "GET" })
  .middleware([requireOrg])
  .validator((d: unknown) => z.object({ candidateId: z.string().uuid() }).parse(d))
  .handler(async ({ data, context }) => {
    const { db } = await import("../server/db");
    const { candidates } = await import("@db/schema");
    const { and, eq } = await import("drizzle-orm");
    const [c] = await db
      .select({ until: candidates.legalHoldUntil, reason: candidates.legalHoldReason })
      .from(candidates)
      .where(and(eq(candidates.id, data.candidateId), eq(candidates.orgId, context.orgId)))
      .limit(1);
    const live = c?.until && c.until.getTime() > Date.now();
    return {
      until: live ? c.until!.toISOString() : null,
      reason: live ? (c?.reason ?? null) : null,
    };
  });

export const setCandidateLegalHold = createServerFn({ method: "POST" })
  .middleware([requireOrg])
  .validator((d: unknown) =>
    z
      .object({
        candidateId: z.string().uuid(),
        until: z.string().datetime().nullable(),
        reason: z.string().max(500),
      })
      .parse(d),
  )
  .handler(async ({ data, context }) => {
    await assertRole(
      context.userId,
      context.orgId,
      [...HANDLERS],
      "Legal holds are set by the HR head or an owner.",
    );
    const r = await import("./retention.server");
    try {
      await r.setLegalHold({
        orgId: context.orgId,
        actorUserId: context.userId,
        candidateId: data.candidateId,
        until: data.until ? new Date(data.until) : null,
        reason: data.reason,
      });
      return { ok: true as const };
    } catch (e) {
      if (e instanceof r.RetentionError) return { ok: false as const, error: e.message };
      throw e;
    }
  });
