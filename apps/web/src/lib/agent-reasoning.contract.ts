/**
 * Contract between the agent runtime (TypeScript) and `services/agents`
 * (Python), stage 2 of docs/refactor/python-ai-migration-plan.md.
 *
 * Python holds an agent's instructions, decides what the model re-reads each
 * turn and what happens after an answer without a tool call. The runtime keeps
 * everything with an effect, so no tool argument, key or id is sent.
 */
import { z } from "zod";

const agent = { agent: z.string().min(1).max(64), version: z.string().min(1).max(32) };

/** Before each model call. */
export const AgentPrepareRequest = z.object({
  ...agent,
  /** The injection and operating rules, which come first and stay in TypeScript. */
  rules: z.string(),
  /** Organisation context, already inside the untrusted-data fence. */
  context: z.string().nullable(),
  /** The run so far, in order. */
  messages: z.array(z.object({ role: z.enum(["user", "assistant", "tool"]), content: z.string() })),
});

export const AgentPrepareReply = z.object({
  system: z.string(),
  thinking: z.enum(["low"]).nullable(),
  /** Old tool results the model re-reads in a shorter form; the rest are unchanged. */
  shortened: z.array(z.object({ index: z.number().int().min(0), content: z.string() })),
});

/** After an answer that called no tool. */
export const AgentNextRequest = z.object({
  ...agent,
  stopReason: z.enum(["tool_use", "end", "max_tokens", "other"]),
  /** Whether this run was already asked once to act after a cut-off reply. */
  nudged: z.boolean(),
});

export const AgentNextReply = z.object({
  move: z.enum(["nudge", "finish", "give_up"]),
  /** What to tell the model (nudge) or the person (give_up). */
  message: z.string().nullable(),
});
