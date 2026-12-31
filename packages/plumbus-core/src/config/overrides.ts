import { z } from 'zod';
import { DataValidationError } from '../errors/index.js';
import type { PlumbusConfig } from '../types/config.js';
import { retryPolicySchema } from './retry.js';

export type ConfigOverrides = {
  [K in keyof PlumbusConfig]?: NonNullable<PlumbusConfig[K]> extends object
    ? Partial<NonNullable<PlumbusConfig[K]>>
    : PlumbusConfig[K];
};
const text = z.string();
const positive = z.number().finite().positive();
const port = positive.int().max(65535);
/**
 * Whole milliseconds Node's timers accept. Matches the environment loader's
 * `AI_*REQUEST_TIMEOUT` and `PROMPT_*_TIMEOUT_MS` rules, so a value refused
 * from env at boot is also refused from `config/app.config.*`.
 */
const timeoutMs = positive.int().max(2_147_483_647);
/** Upper bound on `workers.flowConcurrency`; each slot can hold database connections. */
export const MAX_FLOW_CONCURRENCY = 256;
const ai = z
  .object({
    provider: text,
    apiKey: text,
    model: text,
    baseUrl: text,
    maxTokensPerRequest: z.number().int().nonnegative(),
    dailyCostLimit: z.number().nonnegative(),
    requestTimeout: timeoutMs,
    region: text,
    pricingFilePath: text,
    embeddingModel: text,
    pricingCacheTtlMs: z.number().int().nonnegative(),
    cache: z.union([
      z.boolean(),
      z
        .object({
          system: z.boolean().optional(),
          tools: z.boolean().optional(),
          messages: z.boolean().optional(),
          key: z.string().optional(),
          ttl: z.enum(['30m', '12h']).optional(),
        })
        .strict(),
    ]),
  })
  .partial()
  .strict();
export const configOverridesSchema = z
  .object({
    environment: z.enum(['development', 'staging', 'production']),
    database: z
      .object({
        host: text.min(1),
        port,
        database: text,
        user: text,
        password: text,
        ssl: z.boolean(),
        poolSize: positive.int(),
        statementTimeoutMs: timeoutMs,
        idleInTransactionTimeoutMs: timeoutMs,
        preparedStatements: z.boolean(),
        poolEnforce: z.boolean(),
        poolIdleTimeoutSec: z.number().int().min(0),
        poolConnectTimeoutSec: positive.int(),
      })
      .partial()
      .strict(),
    queue: z
      .object({
        host: text.min(1),
        port,
        password: text,
        prefix: text.min(1),
        url: text.url(),
        backend: z.enum(['memory', 'redis']),
        visibilityTimeoutSec: positive,
        pollIntervalMs: positive,
        reclaimIntervalMs: positive,
        startupTimeoutMs: positive,
        operationTimeoutMs: positive,
        shutdownTimeoutMs: positive,
        concurrency: positive.int(),
      })
      .partial()
      .strict(),
    auth: z
      .object({ provider: text, issuer: text, audience: text, jwksUri: text, secret: text })
      .partial()
      .strict(),
    execution: z
      .object({
        transactionalOutbox: z.boolean(),
        auditSuccessfulQueries: z.boolean(),
        transactionBegin: z.enum(['lazy', 'eager']),
        transactionAcquireTimeoutMs: z.number().int().min(0).max(2_147_483_647),
      })
      .partial()
      .strict(),
    data: z
      .object({
        readCeiling: positive.int().max(2_147_483_647),
        readCeilingMode: z.enum(['warn', 'error']),
      })
      .partial()
      .strict(),
    ai,
    aiProviders: z
      .object({
        defaultProvider: text,
        defaultModel: text,
        providers: z.record(z.string(), ai),
        promptOverrides: z.record(
          z.string(),
          z
            .object({
              provider: text,
              model: text,
              temperature: z.number().min(0).max(2),
              maxTokens: positive.int(),
              timeoutMs,
              reasoning: z.unknown(),
              reasoningEffort: text,
            })
            .partial()
            .strict(),
        ),
        security: z.record(z.string(), z.unknown()),
        cache: ai.shape.cache,
      })
      .partial()
      .strict(),
    mcp: z
      .object({
        agents: z
          .record(
            z.string(),
            z
              .object({ serviceAccountId: text, scopes: z.array(text), tenantId: text.optional() })
              .strict(),
          )
          .optional(),
      })
      .strict(),
    workers: z
      .object({
        enableScheduler: z.boolean().optional(),
        flowConcurrency: positive.int().max(MAX_FLOW_CONCURRENCY).optional(),
        flowStepHistoryLimit: z.number().int().min(0).max(1_000_000).optional(),
        flowSkipDelaysUpToMs: z.number().int().min(0).max(2_147_483_647).optional(),
        eventOutboxPump: z.enum(['all', 'none']).optional(),
        flowLanes: z
          .object({
            reservedUntenanted: z.number().int().min(0).max(MAX_FLOW_CONCURRENCY).optional(),
            maxPerTenant: positive.int().max(MAX_FLOW_CONCURRENCY).optional(),
            maxPerFlow: positive.int().max(MAX_FLOW_CONCURRENCY).optional(),
            lanes: z
              .record(
                text,
                z
                  .object({
                    max: positive.int().max(MAX_FLOW_CONCURRENCY),
                    flows: z.array(text).optional(),
                    domains: z.array(text).optional(),
                  })
                  .strict(),
              )
              .optional(),
            tenantOrder: z.enum(['fair', 'fifo']).optional(),
          })
          .strict()
          .optional(),
        outboxPollIntervalMs: timeoutMs.optional(),
        outboxIdleBackoffMaxMs: z.number().int().nonnegative().max(2_147_483_647).optional(),
        flowPollIntervalMs: timeoutMs.optional(),
        schedulerPollIntervalMs: timeoutMs.optional(),
        scheduleMaxCatchUp: z.number().int().positive().optional(),
        eventDelivery: z
          .object({
            retry: retryPolicySchema.optional(),
            unrouted: z.enum(['deadLetter', 'acknowledge']).optional(),
            ignoredEventTypes: z.array(text).optional(),
          })
          .strict()
          .optional(),
      })
      .strict(),
    complianceProfiles: z.array(text),
  })
  .partial()
  .strict();

export function parseConfigOverrides(input: unknown): ConfigOverrides {
  const parsed = configOverridesSchema.safeParse(input);
  if (!parsed.success) {
    // Values can be secrets. Only report paths and issue codes.
    throw new DataValidationError('Invalid configuration overrides', {
      issues: parsed.error.issues.map((issue) => ({
        path: issue.path.map(String).join('.'),
        code: issue.code,
        ...(issue.code === 'unrecognized_keys' ? { keys: issue.keys } : {}),
      })),
    });
  }
  return parsed.data as ConfigOverrides;
}

const plainRecordSchema = z.record(z.string(), z.unknown());

export function mergeConfig<T extends object>(base: T, override: object): T {
  const result: Record<string, unknown> = { ...base } as Record<string, unknown>;
  for (const [key, value] of Object.entries(override)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype')
      throw new DataValidationError('Unsafe configuration key');
    if (value === undefined) continue;
    const previous = result[key];
    result[key] =
      plainRecordSchema.safeParse(value).success && plainRecordSchema.safeParse(previous).success
        ? mergeConfig(previous as Record<string, unknown>, value as Record<string, unknown>)
        : value;
  }
  return result as T;
}
