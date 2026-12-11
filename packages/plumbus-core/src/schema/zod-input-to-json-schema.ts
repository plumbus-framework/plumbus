import type { z } from 'zod';
import { zodToProviderJsonSchema } from '../ai/zod-to-provider-schema.js';

const jsonSchemaCache = new WeakMap<z.ZodTypeAny, Record<string, unknown>>();

/** Convert a Zod input schema to JSON Schema for MCP tool manifests. */
export function zodInputToJsonSchema(schema: z.ZodTypeAny): Record<string, unknown> {
  const cached = jsonSchemaCache.get(schema);
  if (cached) return cached;
  const converted = zodToProviderJsonSchema(schema).schema;
  jsonSchemaCache.set(schema, converted);
  return converted;
}
