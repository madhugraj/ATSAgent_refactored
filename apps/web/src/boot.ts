/**
 * Composition root (map §4 L5, §5): the one place that wires the platform
 * packages to the app's implementations. apps/web/src/server.ts imports this
 * first thing, so every registration is in place before the first request is
 * served. This is the only file allowed to import the orchestrator on behalf
 * of the kernel — packages never import upward.
 *
 * The voice worker (server/voice/worker.ts) is a separate entry that never
 * imports this file: it sets AGENT_INLINE_KICK=0 and its events are handled by
 * the app's scheduler, exactly as before the kernel move.
 *
 * This module is imported for side effects only (server.ts: `import "./boot"`),
 * and the app's package.json marks everything else `"sideEffects": false` —
 * so "./src/boot.ts" is listed in that `sideEffects` array. Every app-side
 * port/effect module is imported BY NAME and its wire*() function CALLED
 * below: a bare `import "./x"` of a sideEffects:false module is tree-shaken
 * out of the production build (that silently dropped six registrations).
 * scripts/boot-built.test.ts asserts the registrations against the BUILT
 * bundle, not the source.
 *
 * Load timing: the production server (nitro) loads server.ts, and with it this
 * file, on the FIRST HTTP request, not at process start. That is safe because
 * the web process does no work before a request: cron jobs and the agent
 * scheduler arrive as HTTP requests (/api/public/*-tick), and the SLI flusher
 * starts inside the request handler (ensureSliFlusher). Never add module-scope
 * timers or startup jobs to the web entry; they would run unwired.
 */
import { onAgentEvent, onSubjectsDeleted } from "@ats/kernel/server";
import { log, setAgentAlertMailer, setSloNotifier } from "@ats/observability/server";
import { onInboundMail } from "@ats/comms/server";
import { platformAdmins } from "@db/schema";
import { registerDistributionDomainEvents } from "@ats/distribution/server";
import { registerDeskThreadEffects } from "@ats/desk-core/server";
import { registerAppAgentPort } from "./agent-port.server";
import { wireCandidateIdentityEffects } from "./server/candidates/identity-effects.server";
import { wirePipelinePorts } from "./pipeline-ports.server";
// Hiring-desk roles for the pipeline (kernel port, map §11 ruling 12); the
// module registers at load.
import { wireDeskRolesPort } from "./lib/desk-roles.server";
// Approved labour rules for @ats/org's organisation context (V3).
import { wireLabourRulesPort } from "./lib/labour-rules-port.server";
// Production phone-screen grader prompt for @ats/ai's model safety check (V4).
import { wireScreeningPromptPort } from "./lib/screening-prompt-port.server";
// @ats/matching: claim-verification port, candidate.captured handler, 9b shadow hook.
import { wireMatchingPorts } from "./matching-ports.server";
// @ats/ai: the sign-in to the Python ai-core service (off unless configured).
import { wireAiCorePort } from "./ai-core-port.server";
// @ats/std: the 9b parser shadow hook.
import { wireStdPorts } from "./std-ports.server";
// Voice's implementations of the ports interviews calls (scheduling call).
import { wireVoicePorts } from "./server/voice/voice-ports.server";
import { afterSubjectsDeleted, cancelRun } from "./server/agents/runtime.server";

// Load-once assertion for the platform packages (map §5 rule 10): importing
// each server entry here arms its module-level single-instance guard at
// boot, so a duplicated copy anywhere in this bundle fails loudly (throws at
// import) instead of silently splitting the AsyncLocalStorage contexts and
// hook registries.
import "@ats/ai/server";
import "@ats/observability/server";

import { enqueueEmail, formatInOrgTZ, getOrgEmailSettings } from "@ats/comms/server";
import { localInboxHandler } from "./lib/local-inbox.server";
import { emailTransportConfigured, sendTemplateEmail } from "@ats/comms/server";
import { db } from "./server/db";
import { kickAgents } from "./server/agents/orchestrator.server";
import { wiredNames } from "./boot-wired";
import { wireM365Mailbox } from "./lib/m365-mailbox.server";

// An inserted agent event drains this org's pending events and advances its
// runs right away (the orchestrator's inline kick). kickAgents keeps its own
// guards — it is a no-op in tests and when AGENT_INLINE_KICK=0 — and the
// scheduler (/api/public/agent-tick) remains the source of truth.
onAgentEvent((e) => kickAgents(e.orgId));

// Inbound careers mail: the comms transport (map §11 ruling 4a) resolves the
// tenant and hands each mail to the app's handler here — CV parse into the
// talent pool (intake), pre-onboarding document filing (onboarding),
// job-channel sources. local-inbox.server.ts also registers this same handler
// on import, so the single-slot registry is unchanged either way.
onInboundMail(localInboxHandler);

// Alert e-mail leaves the platform packages through injected callbacks
// (map §4 L0 / §5 "notify (SLO alerts)"): foundation never imports comms.
// Here the app registers its own e-mail stack — same recipients, content,
// outbox keys and cadence as before the observability move; without these
// registrations alert e-mail is simply skipped.
setAgentAlertMailer({ enqueueEmail, getOrgEmailSettings, formatInOrgTZ });

// SLO burn alerts: the same member_reminder e-mail to every platform admin as
// before, gated on the deployment's SMTP relay and deduped by the alert's
// idempotency key; awaited, as before. The returned channels land in the
// alert's audit row; a failed send logs and leaves the e-mail channel out.
setSloNotifier(async (notice) => {
  if (!emailTransportConfigured()) return [];
  const admins = await db.select({ email: platformAdmins.email }).from(platformAdmins);
  let sent = 0;
  for (const a of admins) {
    try {
      await sendTemplateEmail("member_reminder", a.email, {
        idempotencyKey: `slo-alert:${notice.alertId}:${notice.severity}:${a.email.toLowerCase()}`,
        templateData: {
          heading: notice.heading,
          message: notice.message,
          actionUrl: notice.actionUrl,
        },
      });
      sent++;
    } catch (e) {
      log.warn("slo.alert.email_failed", { error: e instanceof Error ? e : String(e) });
    }
  }
  return sent ? ["email"] : [];
});

// Thread deletion in @ats/desk-core stops a chat's agent runs through the
// injected runtime effects (map §4 L2: the store package never imports the
// agents runtime). Same calls, same order as the pre-extraction lazy imports
// in desk.server.ts; desk.server.ts registers the same pair at load so
// direct desk imports (tests) are wired too.
registerDeskThreadEffects({ cancelRun, afterSubjectsDeleted });

// The domains start and stop agent runs through the kernel's AgentPort and
// the org run effects (map §4 L2/§5 "AgentPort.enqueue/kick"): org-context
// starts its build run and org-profile kicks the scheduler through the port,
// and a profile reset stops runs through the injected cancelRun — all the
// same runtime/orchestrator calls the pre-port dynamic imports made, in the
// same order. apps/web/src/lib/org-profile.server.ts registers the same pair
// at load so direct shim imports (tests, server-fn wrappers) are wired too.
registerAppAgentPort();
// Candidate intake's identity resolution + CV versions (live 60c03b7) still
// live in the app; identity-effects.server (imported above) registers them.

// Distribution's domain-event subscribers (map §5, runbook §2 distribution
// item 1): advanceRequisitionCore's close branch emits requisition.closed
// through the kernel (Phase 5), and this subscriber closes the postings —
// best-effort, exactly like the direct call it replaced. The handler no-ops
// without a requisitionId, and a double close touches only "pending"/
// "published" posting rows so a second delivery writes nothing.
registerDistributionDomainEvents();

// Candidate erasure (map §5 subjects.deleted): the erase core announces the
// erased candidates through the kernel and the agents runtime's stale-request
// sweep cleans up behind them — live runs whose subject is gone are cancelled
// and their open requests closed — exactly as its interim direct call did
// (app-side until Phase 7 moves the runtime). The event payload names the
// candidates, so later subscribers (training-data capture) can cascade the
// erasure into their own records without re-querying the gone rows.
onSubjectsDeleted((orgId) => afterSubjectsDeleted(orgId));

// App-side kernel ports and effects, called explicitly (see header).
wireCandidateIdentityEffects();
wirePipelinePorts();
wireDeskRolesPort();
wireLabourRulesPort();
wireScreeningPromptPort();
wireMatchingPorts();
wireAiCorePort();
wireStdPorts();
wireVoicePorts();
wireM365Mailbox();

// One startup line naming every wired port; worker-boot-smoke.sh checks it in
// the built bundle.
console.info(`boot.wired ${wiredNames().join(",")}`);
