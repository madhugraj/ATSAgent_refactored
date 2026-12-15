/**
 * Platform-console management of the internal service tokens (refactor plan
 * Phase 9 rule 8: token rotation goes through writeAudit). The tokens
 * authenticate the Python services against POST /api/internal/ai; the storage,
 * constant-time comparison and ingress rules live in
 * server/internal-ai.server.ts.
 *
 * Platform-admin gated like every other platform.* function, and audited.
 */
import { createServerFn } from "@tanstack/react-start";
import { desc, eq } from "drizzle-orm";
import { z } from "zod";

import { db } from "../server/db";
import { serviceTokens, users } from "@db/schema";
import { requirePlatformAdmin } from "./auth.middleware";
import { rotateServiceToken } from "../server/internal-ai.server";
import { ROTATABLE_SERVICES, type ServiceTokenMeta } from "./service-tokens";

/** Service names allowed to hold a token — the Phase 9 services. */
const KNOWN_SERVICES = z.enum(ROTATABLE_SERVICES);

export const rotateServiceTokenFn = createServerFn({ method: "POST" })
  .middleware([requirePlatformAdmin])
  .validator((data: unknown) =>
    z
      .object({
        service: KNOWN_SERVICES,
        // AI_FEATURES allow-list; empty/omitted = allows nothing (explicit
        // lists only).
        allowedFeatures: z.array(z.string().max(64)).max(64).default([]),
      })
      .parse(data),
  )
  .handler(async ({ data, context }) => {
    const token = await rotateServiceToken({
      service: data.service,
      actorEmail: context.email,
      actorUserId: context.userId,
      allowedFeatures: data.allowedFeatures,
    });
    // Shown once — only its encryption lives in the database from here on.
    return { ok: true, token };
  });

export const listServiceTokens = createServerFn({ method: "GET" })
  .middleware([requirePlatformAdmin])
  .handler(async (): Promise<ServiceTokenMeta[]> => {
    // Selected column by column: never the token or its ciphertext.
    const rows = await db
      .select({
        service: serviceTokens.service,
        allowedFeatures: serviceTokens.allowedFeatures,
        createdAt: serviceTokens.createdAt,
        rotatedAt: serviceTokens.rotatedAt,
        rotatedByEmail: users.email,
      })
      .from(serviceTokens)
      .leftJoin(users, eq(users.id, serviceTokens.rotatedBy))
      .orderBy(desc(serviceTokens.rotatedAt));
    return rows.map((r) => ({
      service: r.service,
      allowedFeatures: Array.isArray(r.allowedFeatures) ? r.allowedFeatures : [],
      createdAt: r.createdAt.toISOString(),
      rotatedAt: r.rotatedAt.toISOString(),
      rotatedByEmail: r.rotatedByEmail ?? null,
    }));
  });
