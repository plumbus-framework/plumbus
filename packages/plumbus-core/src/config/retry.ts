import { z } from 'zod';
import { DataValidationError } from '../errors/index.js';

export interface RetryPolicy {
  /** Total calls including the initial call. */
  maxAttempts?: number;
  backoff?: 'fixed' | 'exponential';
  baseDelayMs?: number;
  maxDelayMs?: number;
}
export const retryPolicySchema = z
  .object({
    maxAttempts: z.number().int().min(1).max(1000).optional(),
    backoff: z.enum(['fixed', 'exponential']).optional(),
    baseDelayMs: z.number().finite().nonnegative().optional(),
    maxDelayMs: z.number().finite().nonnegative().optional(),
  })
  .strict();
export function resolveRetryPolicy(
  policy: RetryPolicy | undefined,
  defaults: Required<RetryPolicy>,
): Required<RetryPolicy> {
  const parsed = retryPolicySchema.safeParse(policy ?? {});
  if (!parsed.success)
    throw new DataValidationError('Invalid retry policy', { issues: parsed.error.issues });
  const resolved = { ...defaults, ...parsed.data };
  if (!retryPolicySchema.safeParse(resolved).success)
    throw new DataValidationError('Invalid retry defaults');
  return resolved;
}
export function retryDelay(policy: Required<RetryPolicy>, failedAttempt: number): number {
  return Math.min(
    policy.maxDelayMs,
    policy.baseDelayMs *
      (policy.backoff === 'exponential' ? 2 ** Math.min(failedAttempt - 1, 30) : 1),
  );
}
const PERMANENT_ERROR_CODES = new Set([
  'validation',
  'forbidden',
  'unauthorized',
  'dependencyViolation',
]);

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof Date) &&
    !(value instanceof Map) &&
    !(value instanceof Set) &&
    !(value instanceof Promise)
  );
}

/** Only explicit classification and structural validation/security errors are permanent. */
export function isPermanentFailure(error: unknown): boolean {
  if (!isObjectRecord(error)) return false;
  try {
    const code = error.code;
    if (code !== undefined && typeof code !== 'string') return false;
    const metadata = error.metadata;
    if (metadata !== undefined) {
      if (!isObjectRecord(metadata)) return false;
      const retryable = metadata.retryable;
      if (retryable !== undefined) {
        if (typeof retryable !== 'boolean') return false;
        return !retryable;
      }
    }
    return code !== undefined && PERMANENT_ERROR_CODES.has(code);
  } catch {
    return false;
  }
}

/** A fresh job claim belongs to another worker; retain the delivery for later. */
export function isDeferredDelivery(error: unknown): boolean {
  if (!isObjectRecord(error)) return false;
  try {
    const metadata = error.metadata;
    return isObjectRecord(metadata) && metadata.deliveryDeferred === true;
  } catch {
    return false;
  }
}
