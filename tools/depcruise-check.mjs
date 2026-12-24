// C3 ratchet (phase-1 review): depcruise must run in CI and the warning count
// may only go DOWN. Each phase lowers WARN_MAX as its boundaries land; when a
// package flips its rules to error (plan, recipe step 5) errors fail directly.
// Usage (from apps/web): node ../../tools/depcruise-check.mjs
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const WARN_MAX = 57; // sync live #299 (2026-12-24): +5 app-internal no-cycles from live code, no package boundary crossed (all inside the new match-eval group: workbench, reviewers, reviews, confidence, calibration, fixes), listed for the reviewer in the PR; they resolve when that group moves (after cut-over). Before: 52 — sync live #290 (2026-12-23): +1 app-internal no-cycles from live code, no package boundary crossed (candidates: cv-language.server ↔ pool-skill-search.server), listed for the reviewer in the PR; it resolves when candidates moves (after cut-over). Before: 51 — sync 0d8455a (2026-12-11, live dev/combined, ruling 38): +6 app-internal no-cycles from live code, no package boundary crossed (interviews.functions ↔ slot-offers/panel-review/round-negotiation/interview-reminders/interview-confirmations; orchestrator → round-negotiation-drive → voice scheduling → desk → orchestrator; integrations.server ↔ m365-mailbox), listed in docs/refactor/sync-reports/60c03b7..0d8455a.md for the reviewer; they resolve with the interviews move (after cut-over). Before: 45 — V7 (2026-12-10): −1, meeting-ref and parseVtt moved to @ats/std/shared, so integrations meeting-transcripts no longer imports apps/web (re-measured after #127). Before: 46 — Phase 6 matching move part 1 (2026-12-10): −4, the match/screening cores moved to @ats/matching; capture → verification/autoscore became the claim-verification port and candidate.captured event (V5/V6); the 9b shadow became a matching-owned hook (ruling 31). Before: 50 — ruling 33 (2026-12-10): −1, the thesaurus core moved to @ats/knowledge (L2) and its meaning refresh no longer calls the candidates concept index (candidates composes refreshMeaning downward). Before: 51 — G2 (2026-12-10): −11, labour-policy checkNowCore starts its run through agentPort().enqueue (which registers the built-in agents first), not server/agents + runtime.server. Before: 62 — Phase 6 first PR (2026-12-10): −23, interviews ↔ voice break (slot-offers asks voice for the scheduling call through the kernel scheduling-call port; dialNumber moved to @ats/std/shared, G3) and G1 (interviews.functions closes round requests through AgentPort.closeRoundRequests, not agents/runtime). Before: 85 — requisitions in-package cycle (2026-12-10): −1, the scoring-template read side moved to scoring-template-read.server, so requisitions.server no longer imports scoring-template.server. Before: 86 — V4 (2026-12-10): −12, @ats/ai's red-team check reads the grader prompt through its registered hook (not apps/web screening.server) and imports the gateway directly, not its own barrel. Before: 98 — V3 (2026-12-10): −307, @ats/org reads the approved labour rules through the kernel labour-rules port, not apps/web labour-policy.server (that edge sat on 346 cycles). Before: 405 — comms barrel cycle (2026-12-10): −1, email-outbox imports inboxAddress from ./inbound.server, not its own @ats/comms/server barrel. Before: 406 — ruling 25 (2026-12-09): −2, @ats/audit is L0, so observability → audit (alerts, slo; V1/V2) is legal. Before: 408 — ruling 20 (2026-12-09): the scan now covers packages/*/src and resolves @ats/* through package exports (before, every package edge was unresolved, so code left the count the moment it moved). True count at 84f57d3: 400 no-cycles + 6 packages-never-import-the-app + 2 L0 upward (observability → audit); each listed with owner and fixing phase in docs/refactor/evidence/depcruise-true-count.md. The old 79 measured only the app-internal remainder. Before: 79 — Phase 5 pipeline move (2026-12-09): −34 from 113, the app-internal cycles (including ruling 19's three temporary lazy-import loops from the interviews, shortlist and jd-import re-points) through lib/pipeline.server, stage-events and assessment-timeline died when the cores moved to @ats/pipeline and the app reach-ins became kernel ports (pipeline-ports.server). Before ruling 19: 110 — sync 60c03b7 (2026-12-09): +15 no-cycles edges, all app-internal cycles in live code (agents gates/workflows, interviews, candidates/concept-index, desk, insights), no boundary crossings; listed in docs/refactor/sync-reports/bca8574..60c03b7.md for the reviewer. Before: freeze-exception sync 104 − 9 (Phase 5 requisitions move: the requisitions → boards publish close edge died with the requisition.closed kernel event, and the requisitions.server importers re-pointed to @ats/requisitions + @ats/auth; 17 temporary #87/#90 edges, map §10, remain — resolved in Phase 7). Lower per phase.

// depcruise runs from apps/web (its tsconfig lives there) over the app AND
// every package (ruling 20); this script may be invoked from the repo root
// (CI) or apps/web.
const APP_WEB = join(dirname(fileURLToPath(import.meta.url)), "..", "apps", "web");
const out = execFileSync(
  "bunx",
  [
    "depcruise",
    "--config",
    "../../tools/depcruise.cjs",
    "--exclude",
    "node_modules|\\.output|/dist/",
    "src",
    "../../packages",
  ],
  {
    encoding: "utf8",
    // A big regression prints thousands of violation lines; report it, never
    // crash with ENOBUFS (PR #100 review).
    maxBuffer: 256 * 1024 * 1024,
    cwd: APP_WEB,
    stdio: ["ignore", "pipe", "inherit"],
    shell: process.platform === "win32",
  },
);
const m = out.match(/(\d+) dependency violations \((\d+) errors?, (\d+) warnings?\)/);
if (!m) {
  console.error("depcruise-check: could not parse depcruise output:\n" + out.slice(-400));
  process.exit(2);
}
const [, total, errors, warnings] = m.map(Number);
console.log(
  `depcruise: ${total} violations (${errors} errors, ${warnings} warnings; ratchet max ${WARN_MAX})`,
);
if (errors > 0) {
  console.error(`depcruise-check: ${errors} errors exceed the allowed 0`);
  process.exit(1);
}
if (warnings > WARN_MAX) {
  console.error(
    `depcruise-check: ${warnings} warnings exceed the ratchet (${WARN_MAX}). Fix the new violations or lower WARN_MAX deliberately with the reviewer.`,
  );
  process.exit(1);
}
console.log("depcruise-check: ok");
