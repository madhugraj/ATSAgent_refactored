/**
 * Contract between the AI gateway (TypeScript) and `services/ai-core` (Python).
 *
 * `ai-core` sends one gateway call to one AI provider and reads the reply. The
 * gateway keeps everything else: keys at rest, spend caps, consent, the usage
 * ledger, training capture, failover and output validation
 * (docs/refactor/python-ai-migration-plan.md, stage 1).
 *
 * Every reply lists `attempts`, one per request the provider received or was
 * meant to receive, so the gateway can write one ledger row for each.
 *
 * Server-only: never re-export from `./index`, it names providers.
 */
import { z } from "zod";

/** The key travels with the call and is held in memory for that call only. */
const config = {
  provider: z.enum(["openai", "anthropic", "google"]),
  model: z.string().min(1).max(200),
  apiKey: z.string().min(1).max(4096).nullable(),
  /**
   * Google models through Vertex AI. The gateway signs in and sends the
   * short-lived access token, so a service-account private key never leaves it.
   * `location` is the one to call, already resolved by the gateway.
   */
  vertex: z
    .object({
      project: z.string().regex(/^[a-z0-9][a-z0-9.:-]{0,98}$/),
      location: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/),
      accessToken: z.string().min(1).max(8192),
    })
    .nullable(),
};

const usage = z
  .object({
    promptTokens: z.number().int(),
    completionTokens: z.number().int(),
    totalTokens: z.number().int(),
  })
  .nullable();

const attempts = z.array(
  z.object({
    status: z.enum(["ok", "error"]),
    attempt: z.number().int(),
    durationMs: z.number().int(),
    /** As the provider reported it; null when it reported nothing. */
    usage,
    grounded: z.boolean().nullable(),
    message: z.string().nullable(),
  }),
);

/** `status` is the provider's HTTP status, or 502 when there was no usable reply. */
const outcome = {
  ok: z.boolean(),
  status: z.number().int(),
  message: z.string().nullable(),
  attempts,
};

export const AiCoreJsonRequest = z.object({
  config: z.object(config),
  system: z.string(),
  prompt: z.string(),
  images: z
    .array(
      z.object({
        base64: z.string(),
        contentType: z.enum(["image/png", "image/jpeg", "image/webp"]),
      }),
    )
    .max(8),
  docs: z
    .array(
      z.object({
        base64: z.string(),
        contentType: z.enum(["application/pdf"]),
        fileName: z.string(),
      }),
    )
    .max(2),
  /** Arm the provider's own web search (aiResearchJson). */
  research: z.boolean(),
  timeoutMs: z.number().int().min(1).max(600_000),
});

export const AiCoreJsonReply = z.object({
  ...outcome,
  data: z.unknown(),
  grounded: z.boolean().nullable(),
});

export const AiCoreAgentRequest = z.object({
  config: z.object(config),
  system: z.string(),
  messages: z.array(
    z.object({
      role: z.enum(["user", "assistant", "tool"]),
      content: z.string(),
      toolCalls: z
        .array(
          z.object({
            id: z.string(),
            name: z.string(),
            args: z.unknown(),
            signature: z.string().nullable(),
          }),
        )
        .nullable(),
      toolCallId: z.string().nullable(),
      name: z.string().nullable(),
      isError: z.boolean(),
    }),
  ),
  tools: z.array(z.object({ name: z.string(), description: z.string(), parameters: z.unknown() })),
  maxOutputTokens: z.number().int().min(1).nullable(),
  thinking: z.enum(["low"]).nullable(),
  timeoutMs: z.number().int().min(1).max(600_000),
});

export const AiCoreAgentReply = z.object({
  ...outcome,
  text: z.string(),
  toolCalls: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      args: z.unknown(),
      signature: z.string().nullable(),
    }),
  ),
  stopReason: z.enum(["tool_use", "end", "max_tokens", "other"]).nullable(),
});

export const AiCoreEmbedRequest = z.object({
  /** `model` is the embedding model, from `/v1/embedding-model`. */
  config: z.object(config),
  texts: z.array(z.string()),
  timeoutMs: z.number().int().min(1).max(600_000),
});

export const AiCoreEmbedReply = z.object({ ...outcome, vectors: z.array(z.array(z.number())) });

export const AiCoreTranscribeRequest = z.object({
  /** `model` is the transcription model, chosen by the gateway. */
  config: z.object(config),
  audioBase64: z.string(),
  filename: z.string(),
  contentType: z.string(),
  timeoutMs: z.number().int().min(1).max(600_000),
});

export const AiCoreTranscribeReply = z.object({ ...outcome, transcript: z.string() });

export const AiCoreModelsRequest = z.object({
  provider: z.enum(["openai", "anthropic", "google"]),
  apiKey: z.string().min(1).max(4096),
});

/** Chat models in the provider's own order; the gateway sorts and caches them. */
export const AiCoreModelsReply = z.object({
  ok: z.boolean(),
  models: z.array(z.object({ id: z.string(), label: z.string(), created: z.string().nullable() })),
  /** The newest embedding model the key can use, when the provider lists one. */
  embeddingModel: z.string().nullable(),
});
