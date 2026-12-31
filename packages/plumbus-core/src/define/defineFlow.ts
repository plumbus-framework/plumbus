import { z } from 'zod';
import { resolveRetryPolicy } from '../config/index.js';
import type { FlowDefinition } from '../types/flow.js';
import { validateFlowSteps, validateSchedule } from '../flows/index.js';
import { deepFreeze } from '../types/deep-freeze.js';
import { throwDefineValidationError } from './validation-error.js';
import { isZodSchema } from './is-zod-schema.js';

export function defineFlow<TInput extends z.ZodTypeAny, TState extends z.ZodTypeAny = z.ZodTypeAny>(
  config: FlowDefinition<TInput, TState>,
): FlowDefinition<TInput, TState> {
  if (!config.name) {
    throwDefineValidationError('Flow name is required', { field: 'name' });
  }
  if (!config.domain) {
    throwDefineValidationError('Flow domain is required', { field: 'domain' });
  }
  if (!isZodSchema(config.input)) {
    throwDefineValidationError(`Flow "${config.name}": input must be a Zod schema`, {
      field: 'input',
    });
  }
  if (!Array.isArray(config.steps) || config.steps.length === 0) {
    throwDefineValidationError(`Flow "${config.name}": at least one step is required`, {
      field: 'steps',
    });
  }

  validateFlowSteps(config);
  if (config.schedule) validateSchedule(config.schedule, config.name);
  if (config.retry) {
    if (config.retry.attempts !== undefined && config.retry.maxAttempts !== undefined)
      throwDefineValidationError('Use attempts or maxAttempts, not both', { field: 'retry' });
    if (
      config.retry.attempts !== undefined &&
      !z.number().int().nonnegative().max(999).safeParse(config.retry.attempts).success
    )
      throwDefineValidationError('Invalid legacy retry attempts', { field: 'retry.attempts' });
    const { attempts, ...policy } = config.retry;
    resolveRetryPolicy(policy, {
      maxAttempts: (attempts ?? 0) + 1,
      backoff: 'exponential',
      baseDelayMs: 1000,
      maxDelayMs: 60000,
    });
  }
  return deepFreeze({ ...config });
}
