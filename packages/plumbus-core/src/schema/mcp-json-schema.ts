import type { z } from 'zod';
import { sharedProviderJsonSchema } from '../ai/zod-to-provider-schema.js';
import { zodToJsonOutputSchema } from './json-output-schema.js';
import {
  areStaticZodSchemaGuardsValid,
  cloneJsonValue,
  guardsForReuse,
  type StaticZodSchemaGuards,
} from './static-schema-cache.js';

type JsonSchema = Record<string, unknown>;

interface Converted<T> {
  readonly schema: T;
  readonly guards: StaticZodSchemaGuards;
}

const inputCache = new WeakMap<z.ZodType, Converted<JsonSchema>>();
const outputCache = new WeakMap<z.ZodType, Converted<JsonSchema | undefined>>();

/**
 * `convert(schema)`, reused while what it depends on (shape, defaults, …) stays the same.
 * Returns a copy the caller may change.
 */
function reuse<T extends JsonSchema | undefined>(
  cache: WeakMap<z.ZodType, Converted<T>>,
  schema: z.ZodType,
  convert: (schema: z.ZodType) => T,
): T {
  const cached = cache.get(schema);
  if (cached && areStaticZodSchemaGuardsValid(cached.guards)) return cloneJsonValue(cached.schema);
  const guards = guardsForReuse([schema]);
  const converted = convert(schema);
  if (guards === null) cache.delete(schema);
  else cache.set(schema, { schema: converted, guards });
  return cloneJsonValue(converted);
}

/**
 * JSON Schema of an MCP tool's input. The same conversion as `zodInputToJsonSchema`, except
 * that limits (`minimum`, `maximum`, `minLength`, `maxItems`, …) stay JSON Schema keywords:
 * the structured-output converter moves them into the description because model providers
 * refuse them there, and MCP clients do not.
 */
export function zodToMcpInputSchema(schema: z.ZodType): JsonSchema {
  return reuse(
    inputCache,
    schema,
    (input) => sharedProviderJsonSchema(input, { keepConstraints: true }).schema,
  );
}

function isRecord(value: unknown): value is JsonSchema {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isObjectSchema(schema: unknown): schema is JsonSchema {
  return isRecord(schema) && schema.type === 'object';
}

/** The object schema MCP can publish for `raw`; a union or intersection of objects gets a type. */
function asObjectSchema(raw: unknown): JsonSchema | undefined {
  if (isObjectSchema(raw)) return raw;
  if (!isRecord(raw)) return undefined;
  const branches = raw.anyOf ?? raw.allOf;
  return Array.isArray(branches) && branches.length > 0 && branches.every(isObjectSchema)
    ? { type: 'object', ...raw }
    : undefined;
}

/**
 * JSON Schema of an MCP tool's result (`outputSchema`), or `undefined` when the output is not
 * an object: MCP only allows an object there, so such tools keep their text-only result.
 * It describes the value after `JSON.stringify` and leaves open what has no static JSON shape.
 */
export function zodToMcpOutputSchema(schema: z.ZodType): JsonSchema | undefined {
  return reuse(outputCache, schema, (output) => asObjectSchema(zodToJsonOutputSchema(output)));
}
