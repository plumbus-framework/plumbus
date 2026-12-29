import type { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';

/** @internal Cached schema conversion + pre-indexed object metadata. */
export interface CachedOpenApiSchemaEntry {
  schema: Record<string, unknown>;
  properties?: Record<string, Record<string, unknown>>;
  requiredSet?: ReadonlySet<string>;
}

const openApiSchemaCache = new WeakMap<z.ZodTypeAny, CachedOpenApiSchemaEntry>();

const STATIC_LEAF_TYPE_NAMES = new Set<string>([
  'ZodString',
  'ZodNumber',
  'ZodNaN',
  'ZodBigInt',
  'ZodBoolean',
  'ZodDate',
  'ZodSymbol',
  'ZodUndefined',
  'ZodNull',
  'ZodAny',
  'ZodUnknown',
  'ZodNever',
  'ZodVoid',
  'ZodLiteral',
  'ZodEnum',
  'ZodNativeEnum',
]);

/**
 * Return `true` only when converting `schema` is guaranteed to be pure and static across
 * repeated calls. Dynamic schemas (`ZodDefault`, `ZodLazy`, `ZodEffects`, `ZodCatch`,
 * `ZodFunction`, accessor-backed or dynamically generated `ZodObject` shapes, and any
 * unrecognized Zod type) bypass the cache and convert fresh every time.
 */
function isCacheableZodSchema(schema: unknown, visited: Set<unknown>): boolean {
  if (schema === null || typeof schema !== 'object') {
    return false;
  }
  if (visited.has(schema)) {
    return false;
  }
  visited.add(schema);

  const def = (schema as { _def?: Record<string, unknown> })._def;
  if (def === null || typeof def !== 'object') {
    return false;
  }
  const typeName = def.typeName;
  if (typeof typeName !== 'string') {
    return false;
  }
  if (STATIC_LEAF_TYPE_NAMES.has(typeName)) {
    return true;
  }

  switch (typeName) {
    case 'ZodArray':
    case 'ZodBranded':
      return isCacheableZodSchema(def.type, visited);
    case 'ZodOptional':
    case 'ZodNullable':
    case 'ZodReadonly':
    case 'ZodPromise':
      return isCacheableZodSchema(def.innerType, visited);
    case 'ZodPipeline':
      return isCacheableZodSchema(def.in, visited) && isCacheableZodSchema(def.out, visited);
    case 'ZodIntersection':
      return isCacheableZodSchema(def.left, visited) && isCacheableZodSchema(def.right, visited);
    case 'ZodUnion':
    case 'ZodDiscriminatedUnion': {
      const options = def.options;
      if (!Array.isArray(options)) return false;
      for (const option of options) {
        if (!isCacheableZodSchema(option, visited)) return false;
      }
      return true;
    }
    case 'ZodTuple': {
      const items = def.items;
      if (!Array.isArray(items)) return false;
      for (const item of items) {
        if (!isCacheableZodSchema(item, visited)) return false;
      }
      return def.rest == null || isCacheableZodSchema(def.rest, visited);
    }
    case 'ZodRecord':
    case 'ZodMap':
      return (
        isCacheableZodSchema(def.keyType, visited) && isCacheableZodSchema(def.valueType, visited)
      );
    case 'ZodSet':
      return isCacheableZodSchema(def.valueType, visited);
    case 'ZodObject': {
      if (typeof def.shape !== 'function') return false;
      const shapeFn = def.shape as () => unknown;
      const shape = shapeFn();
      if (shape === null || typeof shape !== 'object' || shapeFn() !== shape) {
        return false;
      }
      const descriptors = Object.getOwnPropertyDescriptors(shape);
      for (const key of Object.keys(descriptors)) {
        const desc = descriptors[key];
        if (!desc || desc.get !== undefined || desc.set !== undefined) {
          return false;
        }
        if (!isCacheableZodSchema(desc.value, visited)) {
          return false;
        }
      }
      return def.catchall == null || isCacheableZodSchema(def.catchall, visited);
    }
    default:
      // Includes ZodDefault, ZodLazy, ZodEffects, ZodCatch, ZodFunction, and any custom/unknown types.
      return false;
  }
}

/**
 * Deep clone JSON Schema values so callers cannot mutate cached entries, while preserving
 * `Date` instances, `RegExp` values, and custom class instances with `toJSON()` (instead of
 * collapsing them into `{}`).
 */
export function cloneJsonSchema<T>(value: T): T {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (value instanceof Date) {
    return new Date(value.getTime()) as unknown as T;
  }
  if (value instanceof RegExp) {
    return new RegExp(value.source, value.flags) as unknown as T;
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
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    const toJSON = (value as { toJSON?: unknown }).toJSON;
    if (typeof toJSON === 'function') {
      return cloneJsonSchema(toJSON.call(value)) as T;
    }
  }
  const src = value as Record<string, unknown>;
  const copy: Record<string, unknown> = {};
  for (const key in src) {
    if (Object.hasOwn(src, key)) {
      const val = src[key];
      const cloned = val !== null && typeof val === 'object' ? cloneJsonSchema(val) : val;
      if (key === '__proto__') {
        Object.defineProperty(copy, key, {
          value: cloned,
          writable: true,
          enumerable: true,
          configurable: true,
        });
      } else {
        copy[key] = cloned;
      }
    }
  }
  return copy as T;
}

function buildOpenApiEntry(schema: z.ZodTypeAny): CachedOpenApiSchemaEntry {
  const json = zodToJsonSchema(schema, {
    $refStrategy: 'none',
    target: 'openApi3',
  }) as Record<string, unknown>;
  const isObject =
    json.type === 'object' && typeof json.properties === 'object' && json.properties !== null;
  return isObject
    ? {
        schema: json,
        properties: json.properties as Record<string, Record<string, unknown>>,
        requiredSet: Array.isArray(json.required) ? new Set(json.required as string[]) : undefined,
      }
    : { schema: json };
}

/**
 * @internal Return the cached OpenAPI JSON Schema entry directly for read-only inspection
 * within `@plumbus/api`. Dynamic schemas bypass the cache and convert fresh on every call.
 * Callers that embed parts of an entry into returned documents must clone those parts via
 * {@link cloneJsonSchema}.
 */
export function getCachedOpenApiEntry(schema: z.ZodTypeAny): CachedOpenApiSchemaEntry {
  const cached = openApiSchemaCache.get(schema);
  if (cached !== undefined) {
    return cached;
  }
  const entry = buildOpenApiEntry(schema);
  if (isCacheableZodSchema(schema, new Set())) {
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
 * Static schemas are cached per Zod schema instance in a WeakMap and deep-cloned on
 * return so caller mutations never corrupt the cache. Dynamic schemas (`ZodDefault`,
 * `ZodLazy`, `ZodEffects`, `ZodCatch`, and accessor-backed `ZodObject` shapes) bypass
 * the cache and convert fresh on every call.
 */
export function zodToOpenApiSchema(schema: z.ZodTypeAny): Record<string, unknown> {
  const cached = openApiSchemaCache.get(schema);
  if (cached !== undefined) {
    return cloneJsonSchema(cached.schema);
  }
  const entry = buildOpenApiEntry(schema);
  if (isCacheableZodSchema(schema, new Set())) {
    openApiSchemaCache.set(schema, entry);
    return cloneJsonSchema(entry.schema);
  }
  return entry.schema;
}
