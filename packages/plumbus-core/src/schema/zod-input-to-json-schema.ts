import type { z } from 'zod';
import { sharedProviderJsonSchema } from '../ai/zod-to-provider-schema.js';
import {
  areStaticZodSchemaGuardsValid,
  cloneJsonValue,
  guardsForReuse,
  type StaticZodSchemaGuards,
} from './static-schema-cache.js';

type JsonSchema = Record<string, unknown>;

const converted = new WeakMap<
  z.ZodTypeAny,
  { schema: JsonSchema; guards: StaticZodSchemaGuards }
>();

/**
 * Convert a Zod input schema to JSON Schema for MCP tool manifests and capability
 * descriptions. The conversion is reused while the schema's defaults stay the same.
 * Returns a fresh copy the caller may change.
 */
export function zodInputToJsonSchema(schema: z.ZodTypeAny): JsonSchema {
  const cached = converted.get(schema);
  if (cached && areStaticZodSchemaGuardsValid(cached.guards)) return cloneJsonValue(cached.schema);
  const guards = guardsForReuse([schema]);
  const fresh = sharedProviderJsonSchema(schema).schema;
  if (guards !== null) converted.set(schema, { schema: fresh, guards });
  return cloneJsonValue(fresh);
}
