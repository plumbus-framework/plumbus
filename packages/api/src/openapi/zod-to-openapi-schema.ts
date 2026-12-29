import type { z } from 'zod';
import { ignoreOverride, parseDef, zodToJsonSchema } from 'zod-to-json-schema';

/** Live shape guard checked on cache hits to catch `z.late.object()` or mutated shapes. */
interface ObjectShapeGuard {
  def: z.ZodObjectDef;
  expectedFields: readonly [string, unknown][];
}

/** Per conversion, reuse every shape read by a live guard, including on invalidation. */
type ShapeSnapshots = Map<z.ZodTypeDef, z.ZodRawShape>;

function readShape(def: z.ZodObjectDef, snapshots: ShapeSnapshots): z.ZodRawShape {
  const previous = snapshots.get(def);
  if (previous !== undefined) return previous;
  const shape = def.shape();
  snapshots.set(def, shape);
  return shape;
}

/** @internal Cached schema conversion + pre-indexed object metadata. */
export interface CachedOpenApiSchemaEntry {
  schema: Record<string, unknown>;
  properties?: Record<string, Record<string, unknown>>;
  requiredSet?: ReadonlySet<string>;
  /** @internal Live shape guards validated on every cache hit. */
  shapeGuards?: readonly ObjectShapeGuard[];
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
 * Return `true` only when converting `schema` is pure and statically cacheable (subject to
 * live {@link ObjectShapeGuard} checks for `ZodObject` shapes). Dynamic schemas (`ZodDefault`,
 * `ZodLazy`, `ZodEffects`, `ZodCatch`, `ZodFunction`, accessor-backed or non-plain-prototype
 * `ZodObject` shapes, and any unrecognized Zod type) bypass the cache and convert fresh every
 * time.
 */
function isCacheableZodSchema(
  schema: unknown,
  visited: Set<unknown>,
  guards: ObjectShapeGuard[],
  snapshots: ShapeSnapshots,
): boolean {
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
      return isCacheableZodSchema(def.type, visited, guards, snapshots);
    case 'ZodOptional':
    case 'ZodNullable':
    case 'ZodReadonly':
    case 'ZodPromise':
      return isCacheableZodSchema(def.innerType, visited, guards, snapshots);
    case 'ZodPipeline':
      return (
        isCacheableZodSchema(def.in, visited, guards, snapshots) &&
        isCacheableZodSchema(def.out, visited, guards, snapshots)
      );
    case 'ZodIntersection':
      return (
        isCacheableZodSchema(def.left, visited, guards, snapshots) &&
        isCacheableZodSchema(def.right, visited, guards, snapshots)
      );
    case 'ZodUnion':
    case 'ZodDiscriminatedUnion': {
      const options = def.options;
      if (!Array.isArray(options)) return false;
      for (const option of options) {
        if (!isCacheableZodSchema(option, visited, guards, snapshots)) return false;
      }
      return true;
    }
    case 'ZodTuple': {
      const items = def.items;
      if (!Array.isArray(items)) return false;
      for (const item of items) {
        if (!isCacheableZodSchema(item, visited, guards, snapshots)) return false;
      }
      return def.rest == null || isCacheableZodSchema(def.rest, visited, guards, snapshots);
    }
    case 'ZodRecord':
    case 'ZodMap':
      return (
        isCacheableZodSchema(def.keyType, visited, guards, snapshots) &&
        isCacheableZodSchema(def.valueType, visited, guards, snapshots)
      );
    case 'ZodSet':
      return isCacheableZodSchema(def.valueType, visited, guards, snapshots);
    case 'ZodObject': {
      if (typeof def.shape !== 'function') return false;
      const objectDef = (schema as z.AnyZodObject)._def;
      const shape = readShape(objectDef, snapshots);
      if (shape === null || typeof shape !== 'object') {
        return false;
      }
      const proto = Object.getPrototypeOf(shape);
      if (proto !== Object.prototype && proto !== null) {
        return false;
      }
      if (Object.getOwnPropertySymbols(shape).length > 0) {
        return false;
      }
      const keys = Object.keys(shape);
      const expectedFields: [string, z.ZodTypeAny][] = [];
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        if (key === undefined) continue;
        const desc = Object.getOwnPropertyDescriptor(shape, key);
        if (!desc || desc.get !== undefined || desc.set !== undefined) {
          return false;
        }
        expectedFields.push([key, desc.value]);
      }
      // Pin the same field references for conversion and for the next cache lookup.
      snapshots.set(objectDef, Object.fromEntries(expectedFields));
      guards.push({ def: objectDef, expectedFields });
      for (const [, field] of expectedFields) {
        if (!isCacheableZodSchema(field, visited, guards, snapshots)) return false;
      }
      return def.catchall == null || isCacheableZodSchema(def.catchall, visited, guards, snapshots);
    }
    default:
      // Includes ZodDefault, ZodLazy, ZodEffects, ZodCatch, ZodFunction, and any custom/unknown types.
      return false;
  }
}

function areShapeGuardsValid(
  guards: readonly ObjectShapeGuard[] | undefined,
  snapshots: ShapeSnapshots,
): boolean {
  if (guards === undefined || guards.length === 0) return true;
  for (let i = 0; i < guards.length; i++) {
    const guard = guards[i];
    if (guard === undefined) continue;
    const shape = readShape(guard.def, snapshots);
    if (shape === null || typeof shape !== 'object') return false;
    const proto = Object.getPrototypeOf(shape);
    if (proto !== Object.prototype && proto !== null) return false;
    if (Object.getOwnPropertySymbols(shape).length > 0) return false;
    const keys = Object.keys(shape);
    const expected = guard.expectedFields;
    if (keys.length !== expected.length) return false;
    for (let j = 0; j < expected.length; j++) {
      const pair = expected[j];
      if (pair === undefined) continue;
      const key = pair[0];
      if (keys[j] !== key) return false;
      const desc = Object.getOwnPropertyDescriptor(shape, key);
      if (
        !desc ||
        desc.get !== undefined ||
        desc.set !== undefined ||
        !Object.is(desc.value, pair[1])
      ) {
        return false;
      }
    }
  }
  return true;
}

function cloneJsonSchemaInternal(
  value: unknown,
  key: string,
  ancestors: Set<object>,
  allowToJson: boolean,
): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (value instanceof Date) {
    return new Date(value.getTime());
  }
  if (value instanceof RegExp) {
    return new RegExp(value.source, value.flags);
  }
  if (ancestors.has(value)) {
    return value;
  }
  if (allowToJson) {
    const toJSON = (value as { toJSON?: unknown }).toJSON;
    if (typeof toJSON === 'function') {
      const converted = (toJSON as (k: string) => unknown).call(value, key);
      if (converted === value) {
        return cloneJsonSchemaInternal(value, key, ancestors, false);
      }
      ancestors.add(value);
      try {
        return cloneJsonSchemaInternal(converted, key, ancestors, false);
      } finally {
        ancestors.delete(value);
      }
    }
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const len = value.length;
      const copy = new Array<unknown>(len);
      for (let i = 0; i < len; i++) {
        const item = value[i];
        copy[i] =
          item !== null && typeof item === 'object'
            ? cloneJsonSchemaInternal(item, String(i), ancestors, true)
            : item;
      }
      return copy;
    }
    const src = value as Record<string, unknown>;
    const copy: Record<string, unknown> = {};
    for (const propKey in src) {
      if (Object.hasOwn(src, propKey)) {
        const val = src[propKey];
        const cloned =
          val !== null && typeof val === 'object'
            ? cloneJsonSchemaInternal(val, propKey, ancestors, true)
            : val;
        if (propKey === '__proto__') {
          Object.defineProperty(copy, propKey, {
            value: cloned,
            writable: true,
            enumerable: true,
            configurable: true,
          });
        } else {
          copy[propKey] = cloned;
        }
      }
    }
    return copy;
  } finally {
    ancestors.delete(value);
  }
}

/**
 * Deep clone JSON Schema values so callers cannot mutate cached entries, while preserving
 * `Date` instances, `RegExp` values, and objects (including plain objects with non-enumerable
 * `toJSON(key)`) so direct conversion and generated OpenAPI schemas serialize identically.
 */
export function cloneJsonSchema<T>(value: T): T {
  return cloneJsonSchemaInternal(value, '', new Set(), true) as T;
}

function buildOpenApiEntry(
  schema: z.ZodTypeAny,
  snapshots: ShapeSnapshots,
): CachedOpenApiSchemaEntry {
  // Redirect captured and lazily encountered object/lazy definitions so each dynamic
  // `z.late.object()` or `z.lazy()` getter is invoked at most once per conversion, even
  // when `isCacheableZodSchema` stopped early on an uncacheable sibling field or when
  // `zod-to-json-schema` invokes `propDef.isOptional()` on a `ZodLazy` property.
  // Application-owned Zod definitions and schemas are never modified (they may be frozen).
  const pinned = new Map<z.ZodTypeDef, z.ZodTypeDef>();
  const pinnedCopies = new Set<z.ZodTypeDef>();
  const pinnedLazySchemas = new Map<z.ZodTypeAny, z.ZodTypeAny>();
  const registerPinned = (orig: z.ZodTypeDef, copy: z.ZodTypeDef): z.ZodTypeDef => {
    pinned.set(orig, copy);
    pinnedCopies.add(copy);
    return copy;
  };
  const getOrPinLazyDef = (lazyDef: z.ZodLazyDef): z.ZodLazyDef => {
    const existing = pinned.get(lazyDef);
    if (existing) return existing as z.ZodLazyDef;
    let resolved: z.ZodTypeAny | undefined;
    let hasResolved = false;
    return registerPinned(lazyDef, {
      ...lazyDef,
      getter: () => {
        if (!hasResolved) {
          resolved = lazyDef.getter();
          hasResolved = true;
        }
        return resolved as z.ZodTypeAny;
      },
    } as z.ZodTypeDef) as z.ZodLazyDef;
  };
  const pinShape = (shape: Record<string, unknown>): Record<string, unknown> => {
    let copied: Record<string, unknown> | undefined;
    for (const [key, value] of Object.entries(shape)) {
      if (
        value &&
        typeof value === 'object' &&
        '_def' in value &&
        (value as z.ZodTypeAny)._def &&
        ((value as z.ZodTypeAny)._def as { typeName?: unknown }).typeName === 'ZodLazy' &&
        typeof ((value as z.ZodTypeAny)._def as z.ZodLazyDef).getter === 'function'
      ) {
        const lazySchema = value as z.ZodTypeAny;
        let schemaCopy = pinnedLazySchemas.get(lazySchema);
        if (!schemaCopy) {
          const lazyCopy = getOrPinLazyDef(lazySchema._def as z.ZodLazyDef);
          const Ctor = lazySchema.constructor as new (def: z.ZodLazyDef) => z.ZodTypeAny;
          schemaCopy = typeof Ctor === 'function' ? new Ctor(lazyCopy) : lazySchema;
          pinnedLazySchemas.set(lazySchema, schemaCopy);
        }
        copied ??= { ...shape };
        copied[key] = schemaCopy;
      }
    }
    return copied ?? shape;
  };
  for (const [def, shape] of snapshots) {
    const pinnedShape = pinShape(shape);
    registerPinned(def, { ...def, shape: () => pinnedShape } as z.ZodTypeDef);
  }
  const json = zodToJsonSchema(schema, {
    $refStrategy: 'none',
    target: 'openApi3',
    override: (def, refs, _seen, forceResolution) => {
      if (pinnedCopies.has(def)) return ignoreOverride;
      const existing = pinned.get(def);
      if (existing) return parseDef(existing, refs, forceResolution);
      if (def && typeof def === 'object') {
        const typeName = (def as { typeName?: unknown }).typeName;
        if (typeName === 'ZodObject' && typeof (def as z.ZodObjectDef).shape === 'function') {
          const objDef = def as z.ZodObjectDef;
          const shape = pinShape(readShape(objDef, snapshots));
          const copy = registerPinned(def, { ...objDef, shape: () => shape } as z.ZodTypeDef);
          return parseDef(copy, refs, forceResolution);
        }
        if (typeName === 'ZodLazy' && typeof (def as z.ZodLazyDef).getter === 'function') {
          const copy = getOrPinLazyDef(def as z.ZodLazyDef);
          return parseDef(copy, refs, forceResolution);
        }
      }
      return ignoreOverride;
    },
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

function resolveOpenApiEntry(schema: z.ZodTypeAny): {
  entry: CachedOpenApiSchemaEntry;
  cached: boolean;
} {
  const snapshots: ShapeSnapshots = new Map();
  const existing = openApiSchemaCache.get(schema);
  if (existing !== undefined) {
    if (areShapeGuardsValid(existing.shapeGuards, snapshots)) {
      return { entry: existing, cached: true };
    }
    openApiSchemaCache.delete(schema);
  }
  const guards: ObjectShapeGuard[] = [];
  const cacheable = isCacheableZodSchema(schema, new Set(), guards, snapshots);
  const entry = buildOpenApiEntry(schema, snapshots);
  if (cacheable) {
    if (guards.length > 0) {
      entry.shapeGuards = guards;
    }
    openApiSchemaCache.set(schema, entry);
    return { entry, cached: true };
  }
  return { entry, cached: false };
}

/**
 * @internal Return the cached OpenAPI JSON Schema entry directly for read-only inspection
 * within `@plumbus/api`. Dynamic schemas bypass the cache and convert fresh on every call.
 * Callers that embed parts of an entry into returned documents must clone those parts via
 * {@link cloneJsonSchema}.
 */
export function getCachedOpenApiEntry(schema: z.ZodTypeAny): CachedOpenApiSchemaEntry {
  return resolveOpenApiEntry(schema).entry;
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
 * Static schemas are cached per Zod schema instance in a WeakMap (with live shape guards
 * catching `z.late.object()` or mutated object shapes) and deep-cloned on return so caller
 * mutations never corrupt the cache. Dynamic schemas (`ZodDefault`, `ZodLazy`, `ZodEffects`,
 * `ZodCatch`, and accessor-backed or non-plain-prototype `ZodObject` shapes) bypass the
 * cache and convert fresh on every call.
 */
export function zodToOpenApiSchema(schema: z.ZodTypeAny): Record<string, unknown> {
  const { entry, cached } = resolveOpenApiEntry(schema);
  return cached ? cloneJsonSchema(entry.schema) : entry.schema;
}
