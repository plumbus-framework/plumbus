import type { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';

/** @internal Cached schema conversion + pre-indexed object metadata. */
export interface CachedOpenApiSchemaEntry {
  schema: Record<string, unknown>;
  properties?: Record<string, Record<string, unknown>>;
  requiredSet?: ReadonlySet<string>;
}

const openApiSchemaCache = new WeakMap<z.ZodTypeAny, CachedOpenApiSchemaEntry>();

/** Fast deep clone for plain JSON Schema values so callers cannot mutate cached entries. */
export function cloneJsonSchema<T>(value: T): T {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    const len = value.length;
    const copy = new Array<unknown>(len);
    for (let i = 0; i < len; i++) {
      const item = value[i];
      copy[i] = item !== null && typeof item === 'object' ? cloneJsonSchema(item) : item;
    }
    return copy as unknown as T;
  }
  const src = value as Record<string, unknown>;
  const copy: Record<string, unknown> = {};
  for (const key in src) {
    if (Object.hasOwn(src, key)) {
      const val = src[key];
      copy[key] = val !== null && typeof val === 'object' ? cloneJsonSchema(val) : val;
    }
  }
  return copy as T;
}

/**
 * @internal Return the cached OpenAPI JSON Schema entry directly for read-only inspection
 * within `@plumbus/api`. Callers that embed parts of it into returned documents must clone
 * those parts via {@link cloneJsonSchema}.
 */
export function getCachedOpenApiEntry(schema: z.ZodTypeAny): CachedOpenApiSchemaEntry {
  let entry = openApiSchemaCache.get(schema);
  if (entry === undefined) {
    const json = zodToJsonSchema(schema, {
      $refStrategy: 'none',
      target: 'openApi3',
    }) as Record<string, unknown>;
    const isObject =
      json.type === 'object' && typeof json.properties === 'object' && json.properties !== null;
    entry = isObject
      ? {
          schema: json,
          properties: json.properties as Record<string, Record<string, unknown>>,
          requiredSet: Array.isArray(json.required)
            ? new Set(json.required as string[])
            : undefined,
        }
      : { schema: json };
    openApiSchemaCache.set(schema, entry);
  }
  return entry;
}

/** @internal Read-only access to the cached OpenAPI JSON Schema object. */
export function getCachedOpenApiSchema(schema: z.ZodTypeAny): Record<string, unknown> {
  return getCachedOpenApiEntry(schema).schema;
}

/**
 * Convert a Zod schema to OpenAPI-compatible JSON Schema.
 * Uses unconstrained zod-to-json-schema (not Anthropic provider limits).
 * Zod object schemas strip unknown keys at runtime by default; we do not
 * force additionalProperties:false beyond what zod-to-json-schema emits.
 *
 * Results are cached per Zod schema instance in a WeakMap and deep-cloned on
 * return so caller mutations never corrupt the cache.
 */
export function zodToOpenApiSchema(schema: z.ZodTypeAny): Record<string, unknown> {
  return cloneJsonSchema(getCachedOpenApiEntry(schema).schema);
}
