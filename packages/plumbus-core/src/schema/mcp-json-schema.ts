import type { z } from 'zod';
import { ignoreOverride, zodToJsonSchema } from 'zod-to-json-schema';
import { describeJsonContents } from './json-outcome.js';
import { zodToProviderJsonSchema } from '../ai/zod-to-provider-schema.js';

type JsonSchema = Record<string, unknown>;

const inputCache = new WeakMap<z.ZodTypeAny, JsonSchema>();
const outputCache = new WeakMap<z.ZodTypeAny, { schema: JsonSchema | undefined }>();

/**
 * JSON Schema of an MCP tool's input. The same conversion as `zodInputToJsonSchema`, except
 * that limits (`minimum`, `maximum`, `minLength`, `maxItems`, …) stay JSON Schema keywords:
 * the structured-output converter moves them into the description because model providers
 * refuse them there, and MCP clients do not.
 */
export function zodToMcpInputSchema(schema: z.ZodTypeAny): JsonSchema {
  const cached = inputCache.get(schema);
  if (cached) return cached;
  const converted = zodToProviderJsonSchema(schema, { keepConstraints: true }).schema;
  inputCache.set(schema, converted);
  return converted;
}

function isRecord(value: unknown): value is JsonSchema {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Keywords a JSON Schema validator can apply more strictly than Zod: other `format` and
 * `pattern` dialects, floating-point `multipleOf`, and `minLength` in code points where Zod
 * counts UTF-16 units.
 */
const STRICTER_THAN_ZOD = new Set(['format', 'pattern', 'multipleOf', 'minLength']);

/**
 * Leaves out those keywords, and `additionalProperties: false`, which would refuse a field
 * added later: a client that validates results must accept every result the capability
 * returned.
 */
function relax(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(relax);
  if (!isRecord(node)) return node;
  const out: JsonSchema = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === '$schema' || STRICTER_THAN_ZOD.has(key)) continue;
    if (key === 'additionalProperties' && value === false) continue;
    if (key === 'properties' && isRecord(value)) {
      // Property names are data, not keywords: a field called `format` must survive.
      out.properties = Object.fromEntries(
        Object.entries(value).map(([name, child]) => [name, relax(child)]),
      );
    } else if (key === 'default' || key === 'const' || key === 'enum') {
      out[key] = value;
    } else {
      out[key] = relax(value);
    }
  }
  return out;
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
 *
 * It describes the value after `JSON.stringify`: a transform's result, a `Map` and a `Set`
 * have no static JSON shape and are left open, and a number that may be infinite may be `null`
 * (`.finite()`, `.int()` or both bounds rule that out).
 */
export function zodToMcpOutputSchema(schema: z.ZodTypeAny): JsonSchema | undefined {
  const cached = outputCache.get(schema);
  if (cached) return cached.schema;
  let converted: JsonSchema | undefined;
  try {
    converted = asObjectSchema(
      relax(
        zodToJsonSchema(schema, {
          $refStrategy: 'none',
          target: 'jsonSchema7',
          pipeStrategy: 'output',
          override: (def) => {
            const { typeName, effect } = def as {
              typeName?: string;
              effect?: { type?: string };
            };
            const open =
              typeName === 'ZodMap' ||
              typeName === 'ZodSet' ||
              typeName === 'ZodNaN' ||
              // The fallback is returned as it is, even when the inner schema refuses it.
              typeName === 'ZodCatch' ||
              (typeName === 'ZodEffects' && effect?.type === 'transform');
            return open ? {} : ignoreOverride;
          },
          postProcess: (json, def) => describeJsonContents(json, def),
        }),
      ),
    );
  } catch {
    // A schema the converter cannot express: the tool is listed without `outputSchema`.
    converted = undefined;
  }
  outputCache.set(schema, { schema: converted });
  return converted;
}
