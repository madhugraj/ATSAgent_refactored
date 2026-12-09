// @ats/ai/shared — browser-safe AI surface.
// The gateway, its ledger and AI_FEATURES, prompt defences and the run scopes
// are server-only (they hold credentials, vendor names and per-tenant state,
// and the client bundle must never pull them in — AGENTS.md). The untrusted-
// text fence is pure string logic, shared with template prompt composition.
export * from "./sanitize-untrusted";
