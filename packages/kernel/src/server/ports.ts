/**
 * Ports the kernel exposes to the rest of the system (map §4 L1, §5). The
 * kernel holds only the registration API — the implementations live in the
 * higher layers and register in the composition root (apps/web/src/boot.ts):
 * no package may import the agents runtime to reach them.
 */
import { log } from "@ats/observability/server";
import type { AgentType } from "@ats/db/server";

/**
 * The agents' entry points, seen from the domains. The names mirror the
 * runtime functions they stand for (kickAgents, startRun,
 * cancelStaleRequests, afterSubjectsDeleted) so the agents package can
 * implement the port without adapting anything.
 */
export type AgentPort = {
  /** Start a run a domain asked for (runtime.startRun). */
  enqueue: (input: {
    orgId: string;
    agentType: AgentType;
    principalUserId: string;
    goal: string;
    subjectType?: string | null;
    subjectId?: string | null;
    triggerEventId?: string | null;
    maxSteps?: number;
    /** Hiring-desk thread; defaults to the thread of the subject's requisition. */
    conversationId?: string | null;
  }) => Promise<{ runId: string }>;
  /** Close open requests a stage change made pointless (runtime.cancelStaleRequests). */
  cancelStale: (
    orgId: string,
    applicationId: string,
    fromStage: string,
    toStage: string,
  ) => Promise<number>;
  /**
   * Call after deleting or erasing records an agent may be working on
   * (requisitions, applications, JDs, offers, candidates). Never fails the
   * deletion (runtime.afterSubjectsDeleted).
   */
  afterSubjectsDeleted: (orgId: string) => Promise<void>;
  /** Best-effort inline kick: drain this org's events and advance its runs now. */
  kick: (orgId: string) => void;
  /**
   * Close open agent requests about an interview round that is decided
   * (runtime.closeRoundRequests; Phase 6 gap G1, so interviews never imports
   * the agents runtime).
   */
  closeRoundRequests: (orgId: string, applicationId: string, level: number) => Promise<number>;
};

let agentPortImpl: AgentPort | null = null;

/** The composition root registers the implementation (boot.ts, later phase). */
export function registerAgentPort(port: AgentPort): void {
  agentPortImpl = port;
}

/** The registered port, or null before boot ran (domains must not assume one). */
export function agentPort(): AgentPort | null {
  return agentPortImpl;
}

/**
 * Domain events (map §5 "cross-cutting events"): a higher layer announces a
 * change ("stage.changed", "requisition.closed", …) and lower or sibling
 * packages react through handlers registered here, instead of importing up.
 */
export type DomainEvent = {
  orgId: string;
  type: string;
  payload?: Record<string, unknown>;
};
export type DomainEventHandler = (e: DomainEvent) => void | Promise<void>;

const domainHandlers: { type: string; handler: DomainEventHandler }[] = [];

/** Subscribe to a domain event by type; returns the unsubscribe function. */
export function onDomainEvent(type: string, handler: DomainEventHandler): () => void {
  const entry = { type, handler };
  domainHandlers.push(entry);
  return () => {
    const i = domainHandlers.indexOf(entry);
    if (i >= 0) domainHandlers.splice(i, 1);
  };
}

/** Handlers registered for a type, in registration order (its emitter reads this). */
export function domainEventHandlers(type: string): DomainEventHandler[] {
  return domainHandlers.filter((h) => h.type === type).map((h) => h.handler);
}

/**
 * Announce a domain event ("requisition.closed", …) to the handlers
 * registered for its type (boot.ts registrations), in registration order —
 * the emit half of onDomainEvent, mirroring emitSubjectsDeleted. A handler
 * that throws never fails the publishing transition (the direct call this
 * replaces was best-effort: closePostingsForRequisition's failures land on
 * the posting rows, and the scheduler's sweep catches anything left).
 */
export async function emitDomainEvent(e: DomainEvent): Promise<void> {
  for (const handler of domainEventHandlers(e.type)) {
    try {
      await handler(e);
    } catch (err) {
      log.warn("kernel.domain_event.handler_failed", {
        org_id: e.orgId,
        type: e.type,
        error: err as Error,
      });
    }
  }
}

/**
 * "Records an agent may be working on were deleted or erased in this org"
 * (candidates erase, dedupe merge) — subscribers close the affected requests.
 * The erased subjects are carried by name so a subscriber can cascade the
 * erasure into its own records without re-querying the gone rows (AGENTS.md
 * training-data invariant: capture names the candidate so erasure cascades).
 */
export type DeletedSubject = { id: string; fullName: string };

export type SubjectsDeletedHandler = (
  orgId: string,
  subjects: DeletedSubject[],
) => void | Promise<void>;

const subjectsHandlers: SubjectsDeletedHandler[] = [];

/** Subscribe to org-wide subject deletion; returns the unsubscribe function. */
export function onSubjectsDeleted(handler: SubjectsDeletedHandler): () => void {
  subjectsHandlers.push(handler);
  return () => {
    const i = subjectsHandlers.indexOf(handler);
    if (i >= 0) subjectsHandlers.splice(i, 1);
  };
}

/** Handlers in registration order (the eraser reads this). */
export function subjectsDeletedHandlers(): SubjectsDeletedHandler[] {
  return [...subjectsHandlers];
}

/**
 * Announce an erasure to the registered subscribers, in registration order,
 * after the deleting transaction has committed. A subscriber that throws
 * never fails the deletion (runtime.afterSubjectsDeleted's own contract: the
 * scheduler's sweep closes anything left on its next tick).
 */
export async function emitSubjectsDeleted(
  orgId: string,
  subjects: DeletedSubject[],
): Promise<void> {
  for (const handler of [...subjectsHandlers]) {
    try {
      await handler(orgId, subjects);
    } catch (e) {
      log.warn("kernel.subjects_deleted.handler_failed", {
        org_id: orgId,
        subjects: subjects.length,
        error: e as Error,
      });
    }
  }
}

/**
 * Hiring-desk roles (map §11 ruling 12): which of these requisitions are run
 * from the hiring desk. On those the person's pick is the decision, so the
 * pipeline (stage-events, autoscore) must not auto-shortlist, send the
 * "you're shortlisted" e-mail or start screening prep. The desk owns the
 * answer (hiring_conversations); the pipeline asks through this port and the
 * composition roots (apps/web/src/boot.ts, the voice worker entry) register
 * the implementation — no pipeline code reads the desk's table.
 */
export type DeskRolesPort = (orgId: string, requisitionIds: string[]) => Promise<Set<string>>;

let deskRolesImpl: DeskRolesPort | null = null;

/** The desk registers its implementation (apps/web/src/lib/desk-roles.server.ts). */
export function registerDeskRolesPort(port: DeskRolesPort | null): void {
  deskRolesImpl = port;
}

/**
 * The registered port. Unregistered FAILS SAFE: outside tests it logs an error
 * and reports every requisition as a desk role, which suppresses the automatic
 * shortlist, its e-mail and the prep job (never starts them by mistake). Under
 * NODE_ENV=test an unwired module sees no desk roles, the pre-desk behaviour.
 */
export function deskRolesPort(): DeskRolesPort {
  if (deskRolesImpl) return deskRolesImpl;
  if (process.env.NODE_ENV === "test") return async () => new Set();
  return async (orgId, requisitionIds) => {
    log.error("kernel.desk_roles_port_unregistered", {
      org_id: orgId,
      count: requisitionIds.length,
    });
    return new Set(requisitionIds.filter(Boolean));
  };
}

/**
 * Screening-kit prep (@ats/pipeline's assessment timeline → the app's
 * screening.functions prepareScreeningKitForPairing): after a written
 * assessment the screening-call kit is rebuilt on its result. The pipeline is
 * L3 and never imports the app, so the composition root registers the
 * implementation (agent-port.server, at load). Callers treat a missing port as
 * a failed refresh (logged, never fails the assessment).
 */
export type ScreeningKitPort = (input: {
  orgId: string;
  candidateId: string;
  requisitionId: string;
  createdBy: string | null;
}) => Promise<unknown>;

let screeningKitImpl: ScreeningKitPort | null = null;

export function registerScreeningKitPort(port: ScreeningKitPort | null): void {
  screeningKitImpl = port;
}

export function screeningKitPort(): ScreeningKitPort | null {
  return screeningKitImpl;
}

/**
 * Labour rules (V3, depcruise-true-count.md; map §11 ruling 20): the approved
 * labour and hiring rules every agent reads in the organisation context
 * (@ats/org orgContextFor). The rules live with the labour-policy agent (the
 * app today, @ats/offers in Phase 6); @ats/org is L2 and never imports the
 * app, so the composition roots register the implementation
 * (apps/web/src/lib/labour-rules-port.server.ts, imported by boot.ts and the
 * voice worker entry).
 */
export type LabourRulesPort = (orgId: string) => Promise<string[]>;

let labourRulesImpl: LabourRulesPort | null = null;

export function registerLabourRulesPort(port: LabourRulesPort | null): void {
  labourRulesImpl = port;
}

/**
 * The registered port. Unregistered FAILS LOUD outside tests: it logs and
 * throws, so no agent ever runs on an organisation context silently missing
 * the rules the HR head approved. Under NODE_ENV=test an unwired module sees
 * no rules.
 */
export function labourRulesPort(): LabourRulesPort {
  if (labourRulesImpl) return labourRulesImpl;
  if (process.env.NODE_ENV === "test") return async () => [];
  return async (orgId) => {
    log.error("kernel.labour_rules_port_unregistered", { org_id: orgId });
    throw new Error("Labour rules port is not registered (import labour-rules-port.server)");
  };
}

/**
 * Scheduling call (Phase 6 first PR, phase6-runbook §0d): interviews' slot
 * offers ask voice to place the AI scheduling call. Interviews is L3 and voice
 * L4, so interviews never imports voice: voice registers the implementation
 * (apps/web/src/server/voice/voice-ports.server.ts, imported by boot.ts and
 * the voice worker entry). Callers treat a missing port as a refused call
 * (slot-offers contactCandidate e-mails the link instead), so no fallback is
 * needed here.
 */
export type SchedulingCallInput = {
  orgId: string;
  applicationId: string;
  requestedBy: string | null;
  requestedRunId: string | null;
  actor: string;
  now?: number;
  /** A person on the team arranged it (may call again about a round already spoken about). */
  byPerson?: boolean;
  /** Arranged by offering the times: the call goes first, the link is held. */
  callFirst?: boolean;
};
export type SchedulingCallPort = (
  input: SchedulingCallInput,
) => Promise<{ callId: string; dueAt: Date; options: number }>;

let schedulingCallImpl: SchedulingCallPort | null = null;

export function registerSchedulingCallPort(port: SchedulingCallPort | null): void {
  schedulingCallImpl = port;
}

export function schedulingCallPort(): SchedulingCallPort | null {
  return schedulingCallImpl;
}

/**
 * Claim verification (Phase 6 matching move, V6): candidates' capture asks
 * matching to verify a new CV's claims and stores the result itself, so it
 * needs the answer back — a port, not an event. Matching registers the
 * implementation (apps/web/src/matching-ports.server.ts, imported by boot.ts
 * and the voice worker). Unregistered: capture logs
 * kernel.claim_verification_port_unregistered and records "verification
 * needs retry", as for any failed verification.
 */
export type ClaimVerificationInput = {
  orgId?: string | null | undefined;
  name: string;
  resumeText: string | null | undefined;
  skills: string[];
  linkedinUrl?: string | null;
  githubUrl?: string | null;
  websiteUrl?: string | null;
  linkedinProfileText?: string | null;
};
export type ClaimVerificationResult = {
  authenticity_score: number;
  claims: unknown;
  red_flags: string[];
  evidence: unknown;
  summary: string;
  model: string;
};
export type ClaimVerificationPort = (
  input: ClaimVerificationInput,
) => Promise<ClaimVerificationResult>;

let claimVerificationImpl: ClaimVerificationPort | null = null;

export function registerClaimVerificationPort(port: ClaimVerificationPort | null): void {
  claimVerificationImpl = port;
}

export function claimVerificationPort(): ClaimVerificationPort | null {
  return claimVerificationImpl;
}

/**
 * Closing a role closes its open applications (live 0d8455a, one live
 * pipeline; ruling 34: a port because the caller needs the outcome).
 * Requisitions sits below pipeline in the L3 chain, so it calls this port and
 * pipeline registers closeApplicationsForRole (apps/web/src/pipeline-ports.server.ts,
 * called by boot.ts and the voice worker; boot-wiring asserted). The caller
 * awaits it and lets errors propagate, as live does: a failed close fails the
 * requisition close. If the port is unregistered, the caller throws.
 */
export type ApplicationsClosePort = (
  orgId: string,
  requisitionId: string,
  actorLabel: string,
) => Promise<unknown>;

let applicationsCloseImpl: ApplicationsClosePort | null = null;

export function registerApplicationsClosePort(port: ApplicationsClosePort | null): void {
  applicationsCloseImpl = port;
}

export function applicationsClosePort(): ApplicationsClosePort | null {
  return applicationsCloseImpl;
}
