import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

import { requireOrg } from "./auth.middleware";
<<<<<<< refactor
import { draftRoleProfile, type RoleProfile } from "@ats/requisitions/server";
||||||| bca8574
import { draftRoleProfile, type RoleProfile } from "./role-profile.server";
=======
import { requireCapability } from "./capabilities.server";
import { draftRoleProfile, type RoleProfile } from "./role-profile.server";
>>>>>>> live 60c03b7

export type { RoleProfile } from "@ats/requisitions/server";

const Input = z.object({
  role: z.string().min(2),
  department: z.string().optional().nullable(),
  location: z.string().default(""),
  experienceMin: z.number().default(0),
  experienceMax: z.number().default(0),
  industry: z.string().optional().nullable(),
});

/** Draft skills, qualifications and responsibilities for a role title. */
export const suggestRoleProfile = createServerFn({ method: "POST" })
  .middleware([requireOrg, requireCapability("pipeline.requisitions")])
  .validator((data: unknown) => Input.parse(data))
  .handler(async ({ data, context }): Promise<RoleProfile> =>
    draftRoleProfile({ ...data, orgId: context.orgId }),
  );
