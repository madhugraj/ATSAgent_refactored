/**
 * Kernel event wiring spec (Phase 3 hardening).
 *
 * Contract (docs/refactor/01-module-boundary-map.md §5, cross-cutting events):
 * `kernel.emitAgentEvent` inserts the agent_events row and then triggers the
 * REGISTERED handlers — replacing today's hard-coded events.ts→orchestrator
 * dynamic import — and apps/web/src/boot.ts registers the orchestrator's
 * kickAgents as the "agent.event" subscriber ("agents orchestrator (kick)").
 *
 * INTENTIONAL STATE — fail-before / pass-after (leave it failing): boot.ts
 * does not exist yet, so this test fails with a clean message today
 * ("boot.ts not present (Phase 3 kernel wiring)") and passes once the kernel
 * wiring lands. The orchestrator module is replaced by a recording stub
 * BEFORE boot is imported, so the spec observes exactly what the wiring
 * calls — the real tick machinery never runs.
 *
 * Run: DATABASE_URL=… SESSION_SECRET=… bun test scripts/boot-wiring.test.ts
 * (the database is needed only once boot.ts exists — today the test fails
 * before any query; expected today: 1 fail with the clean message).
 */
import { expect, mock, test } from "bun:test";
import { join as joinPath } from "node:path";

const BOOT_MODULE = joinPath(import.meta.dir, "../apps/web/src/boot.ts");

/** Every orchestrator kick the wiring fires, in order. */
const kicks: string[] = [];

// Registered BEFORE boot is imported: the wiring (and emitAgentEvent's own
// notification) resolves this stub, never the real orchestrator.
mock.module("../apps/web/src/server/agents/orchestrator.server", () => ({
  kickAgents: (orgId: string) => kicks.push(orgId),
  processAgentEvents: async () => 0,
  pendingEventCount: async () => 0,
  scheduleSweeps: async () => 0,
}));

test("emitAgentEvent triggers the registered handlers; boot.ts registers the orchestrator kick", async () => {
  if (!(await Bun.file(BOOT_MODULE).exists())) {
    throw new Error("boot.ts not present (Phase 3 kernel wiring)");
  }
  await import(BOOT_MODULE);

  const { sql } = await import("../apps/web/src/server/db");
  const { emitAgentEvent } = await import("../apps/web/src/server/agents/events");

  const [org] = (await sql`
    insert into organizations (name, slug)
    values ('Boot Wiring Spec', 'boot-wiring-spec')
    returning id`) as { id: string }[];
  try {
    await emitAgentEvent({
      orgId: org.id,
      type: "requisition.created",
      subjectType: "requisition",
      subjectId: crypto.randomUUID(),
      actorUserId: null,
      payload: { bootWiringSpec: true },
    });
    // The insert half: the event row exists for the org.
    const [row] = (await sql`
      select count(*)::int as n from agent_events
      where org_id = ${org.id} and type = 'requisition.created'`) as { n: number }[];
    expect(row.n).toBe(1);
    // The trigger half: the registered handler kicked the orchestrator for
    // the right org, exactly once (the hard-coded import is gone).
    expect(kicks).toEqual([org.id]);
  } finally {
    await sql`delete from agent_events where org_id = ${org.id}`;
    await sql`delete from organizations where id = ${org.id}`;
  }
});

test("boot registers a requisition.closed handler; emitting one closes the postings", async () => {
  await import(BOOT_MODULE);

  const { sql } = await import("../apps/web/src/server/db");
  const { emitDomainEvent } = await import("../packages/kernel/src/server/ports");
  const { domainEventHandlers } = await import("../packages/kernel/src/server/ports");

  // Registration half: importing boot registered a requisition.closed handler.
  expect(domainEventHandlers("requisition.closed").length).toBeGreaterThanOrEqual(1);

  const slug = `boot-wiring-close-${Date.now()}`;
  let orgId: string;
  let reqId: string;
  try {
    orgId = (
      await sql`
        insert into organizations (name, slug)
        values ('Boot Wiring Close Spec', ${slug})
        returning id`
    )[0]!.id;
    reqId = (
      await sql`
        insert into requisitions (org_id, code, title, status, created_by)
        values (${orgId}, 'REQ-BOOT-CLOSE', 'Boot wiring close spec', 'approved', null)
        returning id`
    )[0]!.id;
    // A published vendor posting and a planned hand posting for the role.
    const [published] = (await sql`
        insert into requisition_board_postings (org_id, requisition_id, provider, status, payload)
        values (${orgId}, ${reqId}, 'linkedin', 'published', '{}')
        returning id`) as { id: string }[];
    const [pending] = (await sql`
        insert into requisition_board_postings (org_id, requisition_id, provider, status, payload)
        values (${orgId}, ${reqId}, 'naukri', 'pending', '{}')
        returning id`) as { id: string }[];
    await emitDomainEvent({
      orgId,
      type: "requisition.closed",
      payload: { requisitionId: reqId, actor: "system" },
    });

    // The published vendor posting is closed; the planned hand posting is
    // withdrawn. (The vendor-side close call fails without credentials —
    // best-effort, same as the direct call it replaced.)
    const [pub] = (await sql`
        select status from requisition_board_postings where id = ${published.id}`) as {
      status: string;
    }[];
    expect(pub.status).toBe("closed");
    const [pen] = (await sql`
        select status from requisition_board_postings where id = ${pending.id}`) as {
      status: string;
    }[];
    expect(pen.status).toBe("withdrawn");
  } finally {
    if (orgId) await sql`delete from requisition_board_postings where org_id = ${orgId}`;
    if (reqId) await sql`delete from requisitions where id = ${reqId}`;
    if (orgId) await sql`delete from organizations where id = ${orgId}`;
  }
});

test("boot registers the desk-roles port; it answers from the desk's threads (ruling 12)", async () => {
  await import(BOOT_MODULE);
  const { sql } = await import("../apps/web/src/server/db");
  const { deskRolesPort } = await import("../packages/kernel/src/server/ports");
  const stamp = Date.now();
  const [org] = (await sql`
      insert into organizations (name, slug, status)
      values ('Boot desk roles', ${`boot-desk-${stamp}`}, 'active') returning id`) as {
    id: string;
  }[];
  const [user] = (await sql`
      insert into users (email) values (${`boot-desk-${stamp}@example.com`}) returning id`) as {
    id: string;
  }[];
  try {
    const mk = async (code: string) =>
      (
        (await sql`
          insert into requisitions (org_id, code, title, status, created_by)
          values (${org!.id}, ${code}, 'Boot desk roles', 'approved', null)
          returning id`) as { id: string }[]
      )[0]!.id;
    const desk = await mk(`REQ-BD-${stamp}`);
    const plain = await mk(`REQ-BP-${stamp}`);
    await sql`
      insert into hiring_conversations (org_id, created_by, requisition_id, kind)
      values (${org!.id}, ${user!.id}, ${desk}, 'hiring')`;
    // Under NODE_ENV=test an unregistered port reports no desk roles, so a
    // hit here proves boot registered the desk's implementation.
    const roles = await deskRolesPort()(org!.id, [desk, plain]);
    expect([...roles]).toEqual([desk]);
  } finally {
    await sql`delete from organizations where id = ${org!.id}`;
    await sql`delete from users where id = ${user!.id}`;
  }
});

test("the voice worker entry (no boot.ts) registers both pipeline/intake ports", async () => {
  // The worker's call paths reach stage-events (desk-roles port) and candidate
  // intake (@ats/candidates identity effects); without these imports the
  // identity port throws there in production. Source check: importing the
  // worker would start its polling loop.
  const src = await Bun.file(
    joinPath(import.meta.dir, "../apps/web/src/server/voice/worker.ts"),
  ).text();
  // Named import + explicit call: a bare import is tree-shaken from the build.
  expect(src).toContain('import { wireDeskRolesPort } from "../../lib/desk-roles.server";');
  expect(src).toMatch(/^wireDeskRolesPort\(\);$/m);
  // Named import + explicit call: a bare import is tree-shaken from the build.
  expect(src).toContain(
    'import { wireCandidateIdentityEffects } from "../candidates/identity-effects.server";',
  );
  expect(src).toMatch(/^wireCandidateIdentityEffects\(\);$/m);
  // Named import + explicit call: a bare import is tree-shaken from the build.
  expect(src).toContain('import { wirePipelinePorts } from "../../pipeline-ports.server";');
  expect(src).toMatch(/^wirePipelinePorts\(\);$/m);
  // Named import + explicit call: a bare import is tree-shaken from the build.
  expect(src).toContain(
    'import { wireLabourRulesPort } from "../../lib/labour-rules-port.server";',
  );
  expect(src).toMatch(/^wireLabourRulesPort\(\);$/m);
  // Named import + explicit call: a bare import is tree-shaken from the build.
  expect(src).toContain('import { wireVoicePorts } from "./voice-ports.server";');
  expect(src).toMatch(/^wireVoicePorts\(\);$/m);
});

test("boot registers voice's scheduling-call port; slot offers fall back to e-mail without it", async () => {
  await import(BOOT_MODULE);
  const { schedulingCallPort } = await import("../packages/kernel/src/server/ports");
  expect(typeof schedulingCallPort()).toBe("function");
  // Unregistered (a process without boot.ts or voice-ports.server): slot-offers
  // throws inside contactCandidate's try, so the candidate is e-mailed the link.
  // Source check — the port cannot be unregistered in-process once boot ran.
  const src = await Bun.file(
    joinPath(import.meta.dir, "../apps/web/src/lib/slot-offers.server.ts"),
  ).text();
  expect(src).toContain('throw new Error("scheduling call port not registered")');
  expect(src).toContain('log.error("kernel.scheduling_call_port_unregistered"');
  expect(src).not.toContain("server/voice/");
});

test("boot registers the labour-rules port; @ats/org reads approved rules through it (V3)", async () => {
  await import(BOOT_MODULE);
  const { sql } = await import("../apps/web/src/server/db");
  const { labourRulesPort } = await import("../packages/kernel/src/server/ports");
  const stamp = Date.now();
  const [org] = (await sql`
      insert into organizations (name, slug, status)
      values ('Boot labour rules', ${`boot-lr-${stamp}`}, 'active') returning id`) as {
    id: string;
  }[];
  try {
    await sql`
      insert into policy_findings (org_id, url, quote, area, summary, rule, status)
      values (${org!.id}, 'https://www.lavoro.gov.it/x', 'q', 'contracts', 's',
              'Boot rule text', 'approved')`;
    // PERMANENT: this assertion guards the test-only [] fallback of
    // labourRulesPort() (reviewer, #102). Under NODE_ENV=test an unregistered
    // port returns no rules, so a line here proves boot registered the
    // labour-policy implementation. Do not remove it while that fallback exists.
    const lines = await labourRulesPort()(org!.id);
    expect(lines).toEqual([
      "• Labour rule (all locations — contracts): Boot rule text (source: www.lavoro.gov.it)",
    ]);
  } finally {
    await sql`delete from organizations where id = ${org!.id}`;
  }
});

test("boot registers the production screening grader prompt for the model safety check (V4)", async () => {
  await import(BOOT_MODULE);
  const { screeningGradePromptPort } =
    await import("../packages/ai/src/server/redteam/screening-prompt-port");
  const { gradeScreeningPrompt } = await import("../apps/web/src/lib/screening.server");
  const port = screeningGradePromptPort();
  expect(typeof port).toBe("function");
  const input = {
    orgId: "00000000-0000-0000-0000-000000000000",
    role: "AI Engineer",
    jdText: "RAG",
    mustHave: ["RAG"],
    candidateName: "the candidate",
    questions: [
      {
        id: "q1",
        focus: "must_have_skill" as const,
        question: "Q?",
        reason: "R",
        expected_answer: "E",
        weak_answer: "W",
        weight: 5,
      },
    ],
    answers: [],
    transcript: "Interviewer: hello",
    mode: "spoken" as const,
  };
  // Same prompt the check used through the old direct import.
  expect(await port!(input)).toEqual(gradeScreeningPrompt(input));
});

test("boot registers @ats/pipeline's ports; an unregistered port fails safe", async () => {
  await import(BOOT_MODULE);
  const { agentPort, applicationsClosePort, screeningKitPort } =
    await import("../packages/kernel/src/server/ports");
  // Registered after boot: stage moves cancel stale agent requests, and the
  // assessment timeline refreshes the screening kit.
  expect(typeof agentPort()?.cancelStale).toBe("function");
  // G1: interviews closes a decided round's agent requests through the port.
  expect(typeof agentPort()?.closeRoundRequests).toBe("function");
  // G2: the labour-policy check starts its run through agentPort().enqueue,
  // whose implementation registers the built-in agents first.
  expect(typeof agentPort()?.enqueue).toBe("function");
  const lp = await Bun.file(
    joinPath(import.meta.dir, "../packages/offers/src/server/labour-policy.server.ts"),
  ).text();
  expect(lp).not.toContain("server/agents/runtime.server");
  expect(lp).not.toContain("ensureAgentsRegistered");
  expect(lp).not.toContain("server/agents/");
  expect(lp).toContain('log.error("kernel.agent_port_unregistered"');
  const ap = await Bun.file(
    joinPath(import.meta.dir, "../apps/web/src/agent-port.server.ts"),
  ).text();
  expect(ap).toMatch(/enqueue: async[\s\S]*ensureAgentsRegistered\(\);[\s\S]*startRun\(input\)/);
  expect(typeof screeningKitPort()).toBe("function");
  // Sync 0d8455a: closing a role closes its applications through this port
  // (ruling 34; requisitions throws if it is unregistered).
  expect(typeof applicationsClosePort()).toBe("function");
  // Unregistered (a process without boot.ts or pipeline-ports.server): each
  // call site throws inside its own try/catch and logs, so the stage move or
  // timeline write still completes. Source check — the ports cannot be
  // unregistered in-process once boot has run.
  const pkg = joinPath(import.meta.dir, "../packages/pipeline/src/server");
  for (const [file, msg] of [
    ["stage-events.server.ts", "agent port not registered"],
    ["assessment-timeline.server.ts", "screening kit port not registered"],
  ] as const) {
    const src = await Bun.file(joinPath(pkg, file)).text();
    const at = src.indexOf(msg);
    expect(at).toBeGreaterThan(0);
    const before = src.slice(0, at);
    expect(before.lastIndexOf("try {")).toBeGreaterThan(before.lastIndexOf("} catch"));
  }
});

test("boot registers @ats/matching's port, event handler and shadow hook (V5/V6, ruling 31)", async () => {
  await import(BOOT_MODULE);
  const k = await import("../packages/kernel/src/server/ports");
  // V6: capture verifies claims through the port and needs the answer back.
  expect(typeof k.claimVerificationPort()).toBe("function");
  // V5: capture's background match runs on candidate.captured.
  expect(k.domainEventHandlers("candidate.captured").length).toBeGreaterThan(0);
  const { matchShadowHook, matchServeHook } =
    await import("../packages/matching/src/server/match-shadow-hook");
  expect(typeof matchShadowHook()).toBe("function");
  expect(typeof matchServeHook()).toBe("function");
  // The voice worker captures too, so it wires the same file.
  const worker = await Bun.file(
    joinPath(import.meta.dir, "../apps/web/src/server/voice/worker.ts"),
  ).text();
  // Named import + explicit call: a bare import is tree-shaken from the build.
  expect(worker).toContain('import { wireMatchingPorts } from "../../matching-ports.server";');
  expect(worker).toMatch(/^wireMatchingPorts\(\);$/m);
  // Unregistered is loud, never silent: capture logs before falling back.
  const capture = await Bun.file(
    joinPath(import.meta.dir, "../packages/candidates/src/server/capture.server.ts"),
  ).text();
  expect(capture).toContain('obsLog.error("kernel.claim_verification_port_unregistered"');
  expect(capture).toContain('obsLog.error("kernel.candidate_captured_unhandled"');
  expect(capture).not.toContain("apps/web/src");
});

test("boot registers the 9b parser shadow as @ats/std's parse-shadow hook (offers prerequisite)", async () => {
  await import(BOOT_MODULE);
  const { parseShadowHook, parseServeHook } =
    await import("../packages/std/src/server/cv-text.server");
  expect(typeof parseShadowHook()).toBe("function");
  // 9c "on" path: registered too, and null (no call) while the service is not on.
  expect(typeof parseServeHook()).toBe("function");
  const worker = await Bun.file(
    joinPath(import.meta.dir, "../apps/web/src/server/voice/worker.ts"),
  ).text();
  // Named import + explicit call: a bare import is tree-shaken from the build.
  expect(worker).toContain('import { wireStdPorts } from "../../std-ports.server";');
  expect(worker).toMatch(/^wireStdPorts\(\);$/m);
});
