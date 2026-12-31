import type { z } from 'zod';
import type { PromptDefinition } from '../types/prompt.js';
import { deepFreeze } from '../types/deep-freeze.js';
import { throwDefineValidationError } from './validation-error.js';
import { isZodSchema } from './is-zod-schema.js';

export function definePrompt<TInput extends z.ZodTypeAny, TOutput extends z.ZodTypeAny>(
  config: PromptDefinition<TInput, TOutput>,
): PromptDefinition<TInput, TOutput> {
  if (!config.name) {
    throwDefineValidationError('Prompt name is required', { field: 'name' });
  }
  if (!isZodSchema(config.input)) {
    throwDefineValidationError(`Prompt "${config.name}": input must be a Zod schema`, {
      field: 'input',
    });
  }
  if (!isZodSchema(config.output)) {
    throwDefineValidationError(`Prompt "${config.name}": output must be a Zod schema`, {
      field: 'output',
    });
  }
  if (config.disableStrictStructuredOutputs && config.requireStrictStructuredOutputs) {
    throwDefineValidationError(
      `Prompt "${config.name}": cannot both disable and require strict structured outputs`,
      { field: 'structuredOutputs' },
    );
  }

  return deepFreeze({ ...config });
}
