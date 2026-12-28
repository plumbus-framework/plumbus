import type { z } from 'zod';
import { zodToProviderJsonSchema } from '../ai/zod-to-provider-schema.js';
import { zodToJsonOutputSchema } from './json-output-schema.js';

type JsonSchema = Record<string, unknown>;

const inputCache = new WeakMap<z.ZodType, JsonSchema>();
const outputCache = new WeakMap<z.ZodType, { schema: JsonSchema | undefined }>();

/**
 * JSON Schema of an MCP tool's input. The same conversion as `zodInputToJsonSchema`, except
 * that limits (`minimum`, `maximum`, `minLength`, `maxItems`, …) stay JSON Schema keywords:
 * the structured-output converter moves them into the description because model providers
 * refuse them there, and MCP clients do not.
 */
export function zodToMcpInputSchema(schema: z.ZodType): JsonSchema {
  const cached = inputCache.get(schema);
  if (cached) return cached;
  const converted = zodToProviderJsonSchema(schema, { keepConstraints: true }).schema;
  inputCache.set(schema, converted);
  return converted;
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
  const cached = outputCache.get(schema);
  if (cached) return cached.schema;
  const converted = asObjectSchema(zodToJsonOutputSchema(schema));
  outputCache.set(schema, { schema: converted });
  return converted;
}
