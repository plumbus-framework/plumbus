import type { z } from 'zod';
import type { EventDefinition } from '../types/event.js';
import { deepFreeze } from '../types/deep-freeze.js';
import { throwDefineValidationError } from './validation-error.js';
import { isZodSchema } from './is-zod-schema.js';

export function defineEvent<TPayload extends z.ZodTypeAny>(
  config: EventDefinition<TPayload>,
): EventDefinition<TPayload> {
  if (!config.name) {
    throwDefineValidationError('Event name is required', { field: 'name' });
  }
  if (!isZodSchema(config.payload)) {
    throwDefineValidationError(`Event "${config.name}": payload must be a Zod schema`, {
      field: 'payload',
    });
  }

  return deepFreeze({ ...config });
}
