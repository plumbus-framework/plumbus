import { z } from '@plumbus/core/zod';
import { ChatLegacyReasoningEffortValues, ChatReasoningLevelValues } from '../types/policy.js';
import { deepFreeze } from '../internal/deep-freeze.js';
import { throwDefineValidationError } from '../internal/validation-error.js';
import { warnMissingChatPromptBaseFields } from './chat-prompt-base-fields.js';
import type { ChatConfig, ChatDefinition } from '../types/chat.js';

const chatConfigSchema = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  access: z.record(z.string(), z.unknown()),
  context: z.array(z.custom()).optional(),
  actions: z.array(z.string()).optional(),
  policy: z
    .object({
      audience: z
        .object({
          roles: z.array(z.string()).min(1),
          default: z.string().optional(),
          mode: z.enum(['strict', 'permissive']).optional(),
        })
        .optional(),
      scope: z
        .object({
          description: z.string().optional(),
          classifier: z.enum(['inline', 'custom']).optional(),
          locales: z.array(z.string()).optional(),
        })
        .optional(),
      reply: z.object({ locale: z.union([z.literal('auto'), z.string()]).optional() }).optional(),
      privacy: z.object({ redact: z.array(z.string()).optional() }).optional(),
      provenance: z
        .object({
          required: z.boolean().optional(),
          minSources: z.number().int().min(0).optional(),
        })
        .optional(),
      behavioral: z
        .object({
          cooldowns: z.array(
            z.object({
              trigger: z.enum(['refusal', 'guardFailure', 'budget']),
              count: z.number().int().min(1),
              windowSeconds: z.number().int().min(0).optional(),
              durationSeconds: z.number().int().min(1),
              scope: z.enum(['session', 'user']).optional(),
            }),
          ),
        })
        .optional(),
      action: z
        .object({
          allowedCapabilities: z.array(z.string()).optional(),
          frameworkExecuteOnConfirm: z.boolean().optional(),
        })
        .optional(),
      toolCalling: z
        .object({
          enabled: z.boolean(),
          capabilities: z.array(z.string()).optional(),
          autoStartFlows: z.array(z.string()).optional(),
          ai: z
            .object({
              provider: z.string().min(1).optional(),
              model: z.string().min(1).optional(),
              reasoning: z
                .discriminatedUnion('mode', [
                  z.object({ mode: z.literal('disabled') }),
                  z.object({
                    mode: z.literal('effort'),
                    effort: z.enum(ChatReasoningLevelValues),
                  }),
                  z.object({
                    mode: z.literal('budget'),
                    maxTokens: z.number().int().min(1),
                  }),
                ])
                .nullable()
                .optional(),
              reasoningEffort: z.enum(ChatLegacyReasoningEffortValues).nullable().optional(),
            })
            .optional(),
          includeNestedAiUsage: z.boolean().optional(),
          orchestration: z.enum(['staged', 'agent']).optional(),
          scopePreflight: z.boolean().optional(),
          readOnlyQueries: z.boolean().optional(),
          maxToolRounds: z.number().int().min(1).max(20).optional(),
          maxTools: z.number().int().min(1).max(64).optional(),
          flowAwaitMs: z.number().int().min(0).max(120_000).optional(),
          flowPollIntervalMs: z.number().int().min(50).max(10_000).optional(),
          flowAwaitBudgetMsPerTurn: z.number().int().min(0).max(120_000).optional(),
          maxFlowStartsPerTurn: z.number().int().min(0).max(20).optional(),
          confirmationTtlMs: z.number().int().min(60_000).max(3_600_000).optional(),
        })
        .optional(),
    })
    .optional(),
  budget: z.record(z.string(), z.unknown()).optional(),
  history: z
    .object({
      includeLastTurns: z.number().int().min(1).optional(),
      summarize: z
        .union([
          z.literal(false),
          z.object({
            strategy: z.enum(['rolling', 'threshold']),
            thresholdTurns: z.number().int().optional(),
            targetTokens: z.number().int().optional(),
            locale: z.string().min(1).optional(),
          }),
        ])
        .optional(),
    })
    .optional(),
  instructions: z.array(z.string()).optional(),
  prompt: z.custom().optional(),
  answerOf: z
    .custom<(output: unknown) => string>((value) => typeof value === 'function', {
      message: 'answerOf must be a function (output) => string',
    })
    .optional(),
  clientActions: z
    .object({
      schema: z.custom<{ safeParse: unknown }>(
        (value) =>
          typeof value === 'object' &&
          value !== null &&
          typeof (value as { safeParse?: unknown }).safeParse === 'function',
        { message: 'clientActions.schema must be a zod schema' },
      ),
      maxPerReply: z.number().int().min(1).max(10).optional(),
    })
    .optional(),
  persistence: z
    .object({
      messageContent: z.enum(['server', 'client']),
      saveToDb: z.boolean().optional(),
    })
    .optional(),
  exposeAs: z.enum(['capability', 'sse', 'both']).optional(),
  streaming: z.boolean().optional(),
  streamDeltas: z
    .union([
      z.boolean(),
      z.object({
        gate: z
          .custom<(partialOutput: unknown) => boolean>((value) => typeof value === 'function', {
            message: 'streamDeltas.gate must be a function',
          })
          .optional(),
        extractText: z
          .custom<(partialOutput: unknown) => string | null>(
            (value) => typeof value === 'function',
            { message: 'streamDeltas.extractText must be a function' },
          )
          .optional(),
      }),
    ])
    .optional(),
});

let warnedEmptyContext = false;

export function defineChat(config: ChatConfig): ChatDefinition {
  const parsed = chatConfigSchema.safeParse(config);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.map(String).join('.')}: ${issue.message}`)
      .join('; ');
    throwDefineValidationError(`defineChat: ${detail}`);
  }

  const agentToolOrchestration =
    config.policy?.toolCalling?.enabled === true &&
    config.policy.toolCalling.orchestration === 'agent';

  if ((!config.context || config.context.length === 0) && !agentToolOrchestration) {
    if (!warnedEmptyContext) {
      warnedEmptyContext = true;
      console.warn(
        '[@plumbus/chat] defineChat: context is empty — chat has no grounding sources (valid but uncommon).',
      );
    }
  }

  if (config.answerOf && !config.prompt) {
    throwDefineValidationError(
      'defineChat: answerOf reads a custom prompt output — it requires `prompt`',
    );
  }

  if (config.prompt && !agentToolOrchestration) {
    warnMissingChatPromptBaseFields(config.prompt, {
      answerSupplied: config.answerOf !== undefined,
    });
  }

  const audience = config.policy?.audience;
  if (audience && (audience.mode ?? 'strict') === 'strict' && audience.roles.length === 0) {
    throwDefineValidationError('defineChat: audience.roles must not be empty in strict mode');
  }

  const saveToDb = config.persistence?.saveToDb ?? true;
  if (!saveToDb && config.persistence?.messageContent === 'server') {
    throwDefineValidationError(
      "defineChat: persistence.saveToDb=false requires persistence.messageContent='client' — there is no chat_turn row to hold server-side content",
    );
  }
  const legacyAllowlist = config.policy?.action?.allowedCapabilities ?? config.actions ?? [];
  const toolCallingEnabled = config.policy?.toolCalling?.enabled === true;
  if (!saveToDb && legacyAllowlist.length > 0) {
    throwDefineValidationError(
      'defineChat: persistence.saveToDb=false cannot coexist with an action allowlist (actions / policy.action.allowedCapabilities) — pending actions require chat_pending_action rows to survive across requests',
    );
  }
  if (!saveToDb && toolCallingEnabled) {
    throwDefineValidationError(
      'defineChat: persistence.saveToDb=false cannot coexist with policy.toolCalling.enabled — tool execution records require chat_turn rows',
    );
  }
  if (toolCallingEnabled && legacyAllowlist.length > 0) {
    throwDefineValidationError(
      'defineChat: policy.toolCalling.enabled cannot be combined with the legacy action allowlist (actions / policy.action.allowedCapabilities) — choose one action path',
    );
  }
  if (toolCallingEnabled && agentToolOrchestration && !config.prompt) {
    throwDefineValidationError(
      "defineChat: policy.toolCalling.orchestration='agent' requires a custom plain-text prompt",
    );
  }
  const toolAi = config.policy?.toolCalling?.ai;
  if (toolAi?.reasoning !== undefined && toolAi.reasoningEffort !== undefined) {
    throwDefineValidationError(
      'defineChat: policy.toolCalling.ai cannot set both reasoning and deprecated reasoningEffort',
    );
  }

  // Fold the legacy top-level `actions` list into `policy.action.allowedCapabilities`
  // (Path A allowlist) so the runtime reads a single source. `policy.action`
  // takes precedence when both are set.
  const legacyActions = config.actions ?? [];
  const normalizedPolicy =
    config.policy || legacyActions.length > 0
      ? {
          ...config.policy,
          ...(legacyActions.length > 0 && !config.policy?.action?.allowedCapabilities
            ? { action: { ...config.policy?.action, allowedCapabilities: legacyActions } }
            : {}),
        }
      : undefined;

  return deepFreeze({
    ...config,
    ...(normalizedPolicy ? { policy: normalizedPolicy } : {}),
    context: config.context ?? [],
    persistence: {
      messageContent: config.persistence?.messageContent ?? 'server',
      saveToDb,
    },
    exposeAs: config.exposeAs ?? 'sse',
    streaming: config.streaming ?? true,
    kind: 'chat' as const,
  });
}
