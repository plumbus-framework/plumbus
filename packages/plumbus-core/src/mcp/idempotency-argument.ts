import { zodInputToJsonSchema } from '../schema/zod-input-to-json-schema.js';
import type { CapabilityContract } from '../types/capability.js';

/** `tools/call` `params._meta` key that carries an idempotency key (wins over the argument). */
export const MCP_IDEMPOTENCY_META_KEY = 'dev.plumbus/idempotency-key';

/** Optional tool argument injected into idempotent tools' input schemas. */
export const MCP_IDEMPOTENCY_KEY_ARGUMENT = 'idempotencyKey';

/** Shown to the model on the injected `idempotencyKey` argument. */
export function mcpIdempotencyKeyDescription(mode: 'required' | 'optional'): string {
  const lead =
    mode === 'required'
      ? 'Required idempotency key for safe retries.'
      : 'Optional idempotency key for safe retries.';
  return `${lead} Generate a new unique value (for example a UUID) for each logical operation, and send the same value again when you retry that same operation after a timeout, error or lost response, so it runs only once. Never reuse a value for a different operation.`;
}

/** True when the capability declares an idempotency policy, so MCP injects the key argument. */
export function hasMcpIdempotencyArgument(cap: CapabilityContract): boolean {
  return cap.idempotency !== undefined;
}

/**
 * True when the capability's own input already declares a top-level `idempotencyKey`
 * property, which would collide with the injected argument.
 */
export function declaresMcpIdempotencyKeyField(cap: CapabilityContract): boolean {
  const schema = zodInputToJsonSchema(cap.input);
  const properties = schema.properties;
  return (
    properties !== null &&
    typeof properties === 'object' &&
    Object.hasOwn(properties as Record<string, unknown>, MCP_IDEMPOTENCY_KEY_ARGUMENT)
  );
}

/**
 * Add the optional `idempotencyKey` string argument to an object input schema. Non-object
 * schemas are returned unchanged (those tools take the key from `_meta` only).
 */
export function injectMcpIdempotencyArgument(
  inputSchema: Record<string, unknown>,
  mode: 'required' | 'optional',
): Record<string, unknown> {
  if (inputSchema.type !== 'object') {
    return inputSchema;
  }
  const properties =
    inputSchema.properties !== null && typeof inputSchema.properties === 'object'
      ? (inputSchema.properties as Record<string, unknown>)
      : {};
  return {
    ...inputSchema,
    properties: {
      ...properties,
      [MCP_IDEMPOTENCY_KEY_ARGUMENT]: {
        type: 'string',
        minLength: 1,
        maxLength: 255,
        description: mcpIdempotencyKeyDescription(mode),
      },
    },
  };
}
