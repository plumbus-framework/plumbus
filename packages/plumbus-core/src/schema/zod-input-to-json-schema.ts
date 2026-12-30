import type { z } from 'zod';
import { zodToProviderJsonSchema } from '../ai/zod-to-provider-schema.js';
import { cloneJsonValue } from './static-schema-cache.js';

/**
 * Convert a Zod input schema to JSON Schema for MCP tool manifests and capability
 * descriptions. Delegates static caching to `zodToProviderJsonSchema` and returns a
 * fresh mutable clone so callers can mutate the result safely.
 */
export function zodInputToJsonSchema(schema: z.ZodTypeAny): Record<string, unknown> {
  return cloneJsonValue(zodToProviderJsonSchema(schema).schema);
}
