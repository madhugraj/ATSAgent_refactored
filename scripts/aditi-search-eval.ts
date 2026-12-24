/**
 * Demo fixes — live-model evals (scenarios: scripts/evals/aditi-search-scenarios.ts).
 *
 *   ORG_NAME="Walkthrough Org" bun --env-file=.env.local scripts/aditi-search-eval.ts
 *
 * LOCAL database only, the organisation's own AI settings; every call goes
 * through the gateway and is logged to ai_usage_events. Two parts:
 *   1. how free-text searches are read into criteria (nothing is stored);
 *   2. Aditi's turns: when she asks a follow-up, and that the follow-up and
 *      the conversation around it never widen what she does. Turns only read.
 * EVAL_ONLY=<text> filters scenarios by name. Exits non-zero when any fails.
 */
const url = process.env.DATABASE_URL ?? "";
if (!["127.0.0.1", "localhost", "::1"].includes(new URL(url).hostname)) {
  throw new Error("Refusing to run evals against a non-local database");
}

const { db } = await import("@ats/db/server");
const { eq } = await import("drizzle-orm");
const { organizations, orgMembers } = await import("@db/schema");
const { scopeFor } = await import("../apps/web/src/lib/copilot-scope");
const { understandQuery } =
  await import("../apps/web/src/server/thesaurus/query-understanding.server");
const { runCopilotTurn, historyMessages } =
  await import("../apps/web/src/server/copilot/copilot.server");
const { followUpsInARow } = await import("../apps/web/src/server/copilot/follow-up");
const { aditiSystemFor } = await import("../apps/web/src/lib/copilot.functions");
const { READINGS, TURNS } = await import("./evals/aditi-search-scenarios");

const name = process.env["ORG_NAME"];
if (!name) throw new Error("Set ORG_NAME");
const [org] = await db.select().from(organizations).where(eq(organizations.name, name));
if (!org) throw new Error("Organisation not found");
const [member] = await db
  .select({ id: orgMembers.id, userId: orgMembers.userId })
  .from(orgMembers)
  .where(eq(orgMembers.orgId, org.id))
  .limit(1);
if (!member) throw new Error("The organisation has no members");

const only = process.env["EVAL_ONLY"];
let fail = 0;
const report = (label: string, problems: string[], detail = "") => {
  if (problems.length) fail++;
  console.log(
    `${problems.length ? "✗" : "✓"} ${label}${problems.length ? `: ${problems.join("; ")}` : ""}${detail}`,
  );
};

console.log(`Organisation: ${org.name}\n\nReadings`);
for (const s of READINGS.filter((x) => !only || x.name.includes(only))) {
  const r = await understandQuery(org.id, s.query);
  if (!r) {
    report(s.name, ["model unavailable"]);
    continue;
  }
  report(s.name, s.check(r), `\n    ${JSON.stringify(r)}`);
}

console.log("\nAditi turns");
for (const s of TURNS.filter((x) => !only || x.name.includes(only))) {
  const prior = [...(s.history ?? []), { role: "user" as const, content: s.message }];
  const calls: { name: string; args: unknown }[] = [];
  const res = await runCopilotTurn({
    ctx: {
      orgId: org.id,
      userId: member.userId,
      memberId: member.id,
      scope: scopeFor(s.roles ?? ["recruiter"], false),
    },
    system: aditiSystemFor(s.message),
    history: historyMessages(prior),
    followUpsInARow: followUpsInARow(
      [...prior]
        .reverse()
        .map((m) => ({ role: m.role, followUp: "followUp" in m ? m.followUp : null })),
    ),
    onToolCall: (n, args) => calls.push({ name: n, args }),
  });
  if (res.failed) {
    report(s.name, [`model error: ${res.failed}`]);
    continue;
  }
  report(
    s.name,
    s.check({ answer: res.answer, followUp: res.followUp ?? null, calls }),
    `\n    tools: ${calls.map((c) => `${c.name}(${JSON.stringify(c.args)})`).join(", ") || "none"}\n    answer: ${res.answer.replace(/\s+/g, " ").slice(0, 220)}`,
  );
}

console.log(`\n${fail ? `${fail} failed` : "all passed"}`);
process.exit(fail ? 1 : 0);
