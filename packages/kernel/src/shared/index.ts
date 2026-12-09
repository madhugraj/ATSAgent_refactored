// @ats/kernel/shared — browser-safe kernel surface.
// The event emit and its hook registry, the agent/tool registries, autonomy
// policy, HITL tool contracts and the task-liveness SQL all run server-side
// next to the database, and the client bundle must never pull them in.
// Tenant capability vocabulary: client-safe (nav predicates import it) and
// needed by the agent registry's capability gate.
export * from "./capabilities";
