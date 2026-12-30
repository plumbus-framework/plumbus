import type { z } from 'zod';

/**
 * Live structural guards recorded when validating that a Zod schema is static
 * enough to cache its converted JSON Schema safely.
 */
export interface StaticZodSchemaGuards {
  /** Values application code computes, which must still be the ones converted. */
  liveValues?: Array<{ read: () => unknown; value: unknown }>;
  shapeGuards: Array<{
    def: Record<string, unknown>;
    shapeFn: () => unknown;
    expectedFields: [string, unknown][];
  }>;
  arrayGuards: Array<{
    source: readonly unknown[];
    expectedItems: unknown[];
  }>;
  recordGuards: Array<{
    source: Record<string, unknown>;
    expectedEntries: [string, unknown][];
  }>;
  effectGuards: Array<{
    def: Record<string, unknown>;
    effect: Record<string, unknown>;
  }>;
}

export function createStaticZodSchemaGuards(): StaticZodSchemaGuards {
  return {
    shapeGuards: [],
    arrayGuards: [],
    recordGuards: [],
    effectGuards: [],
  };
}

/**
 * Structurally true only when `schema` is guaranteed to reject `undefined` without
 * coercion or invoking any user-defined callbacks. When a `.refine()` / `.superRefine()`
 * wraps such a schema, Zod's `.isOptional()` / `.safeParse(undefined)` short-circuits
 * before executing the refinement callback, so JSON Schema generation never depends on
 * the refinement closure.
 */
function isDefinitelyNonOptional(schema: unknown, seen = new Set<unknown>()): boolean {
  if (!schema || typeof schema !== 'object') return false;
  if (seen.has(schema)) return false;
  seen.add(schema);
  const def = (schema as { _def?: Record<string, unknown> })._def;
  if (!def || typeof def !== 'object') return false;
  switch (def.typeName) {
    case 'ZodString':
    case 'ZodNumber':
    case 'ZodBoolean':
    case 'ZodBigInt':
    case 'ZodDate':
      // Coercing primitives (e.g. `z.coerce.string()`, `z.coerce.boolean()`) coerce
      // `undefined` into a concrete value before passing it to an outer `.refine()`.
      return !def.coerce;
    case 'ZodObject':
    case 'ZodArray':
    case 'ZodTuple':
    case 'ZodRecord':
    case 'ZodMap':
    case 'ZodSet':
    case 'ZodEnum':
    case 'ZodNativeEnum':
    case 'ZodDiscriminatedUnion':
      return true;
    case 'ZodLiteral':
      return def.value !== undefined;
    case 'ZodReadonly':
    case 'ZodBranded':
      return isDefinitelyNonOptional(def.innerType ?? def.type, seen);
    default:
      return false;
  }
}

/**
 * Returns true only when `schema` is composed solely of static Zod primitives and
 * containers whose JSON Schema output is pure JSON (no `.default()`, `.catch()`,
 * `.lazy()`, `.transform()` / `.preprocess()`, `.promise()`, optional/coerced/piped
 * refinements, or accessor-backed shapes). Non-optional `.refine()` / `.superRefine()`
 * wrappers on non-coercing schemas are cached with live guards so mutations invalidate
 * cached entries automatically.
 */
export function isCacheableStaticZodSchema(
  schema: unknown,
  seen: Set<unknown>,
  guards: StaticZodSchemaGuards,
  disallowEffects = false,
  seenNoEffects: Set<unknown> = new Set(),
): boolean {
  if (!schema || typeof schema !== 'object') return false;
  const activeSeen = disallowEffects ? seenNoEffects : seen;
  if (activeSeen.has(schema)) return true;
  activeSeen.add(schema);
  const def = (schema as { _def?: Record<string, unknown> })._def;
  if (!def || typeof def !== 'object') return false;
  const typeName = def.typeName;
  if (
    typeName === 'ZodLazy' ||
    typeName === 'ZodDefault' ||
    typeName === 'ZodCatch' ||
    typeName === 'ZodPromise'
  ) {
    return false;
  }
  if (typeName === 'ZodEffects') {
    if (disallowEffects) return false;
    const effect = def.effect as Record<string, unknown> | undefined;
    if (!effect || typeof effect !== 'object') return false;
    const desc = Object.getOwnPropertyDescriptor(effect, 'type');
    if (!desc || desc.get !== undefined || desc.set !== undefined || desc.value !== 'refinement') {
      return false;
    }
    // Only cache refinements whose inner schema structurally rejects `undefined` without
    // coercion: `zod-to-json-schema` calls `.isOptional()` (`safeParse(undefined)`), which
    // invokes the refinement callback whenever the inner schema accepts or coerces `undefined`.
    if (!isDefinitelyNonOptional(def.schema)) {
      return false;
    }
    guards.effectGuards.push({ def, effect });
    return isCacheableStaticZodSchema(def.schema, seen, guards, disallowEffects, seenNoEffects);
  }
  if (typeName === 'ZodObject') {
    const shapeFn = def.shape;
    if (typeof shapeFn !== 'function') return false;
    let shape: unknown;
    try {
      shape = (shapeFn as () => unknown)();
    } catch {
      return false;
    }
    if (!shape || typeof shape !== 'object') return false;
    const proto = Object.getPrototypeOf(shape);
    if (proto !== Object.prototype && proto !== null) return false;
    if (Object.getOwnPropertySymbols(shape).length > 0) return false;
    const expectedFields: [string, unknown][] = [];
    for (const key of Object.keys(shape)) {
      const desc = Object.getOwnPropertyDescriptor(shape, key);
      if (!desc || desc.get !== undefined || desc.set !== undefined) return false;
      expectedFields.push([key, desc.value]);
      if (!isCacheableStaticZodSchema(desc.value, seen, guards, disallowEffects, seenNoEffects)) {
        return false;
      }
    }
    guards.shapeGuards.push({ def, shapeFn: shapeFn as () => unknown, expectedFields });
    if (
      def.catchall &&
      !isCacheableStaticZodSchema(def.catchall, seen, guards, disallowEffects, seenNoEffects)
    ) {
      return false;
    }
    return true;
  }
  if (typeName === 'ZodArray') {
    return isCacheableStaticZodSchema(def.type, seen, guards, disallowEffects, seenNoEffects);
  }
  if (
    typeName === 'ZodOptional' ||
    typeName === 'ZodNullable' ||
    typeName === 'ZodBranded' ||
    typeName === 'ZodReadonly'
  ) {
    return isCacheableStaticZodSchema(
      def.innerType ?? def.type,
      seen,
      guards,
      disallowEffects,
      seenNoEffects,
    );
  }
  if (typeName === 'ZodEnum') {
    if (!Array.isArray(def.values)) return false;
    guards.arrayGuards.push({ source: def.values, expectedItems: [...def.values] });
    return true;
  }
  if (typeName === 'ZodNativeEnum') {
    if (!def.values || typeof def.values !== 'object') return false;
    const source = def.values as Record<string, unknown>;
    const expectedEntries: [string, unknown][] = [];
    for (const key of Object.keys(source)) {
      const desc = Object.getOwnPropertyDescriptor(source, key);
      if (!desc || desc.get !== undefined || desc.set !== undefined) return false;
      expectedEntries.push([key, desc.value]);
    }
    guards.recordGuards.push({ source, expectedEntries });
    return true;
  }
  if (typeName === 'ZodTuple') {
    const items = Array.isArray(def.items) ? def.items : [];
    guards.arrayGuards.push({ source: items, expectedItems: [...items] });
    for (const item of items) {
      if (!isCacheableStaticZodSchema(item, seen, guards, disallowEffects, seenNoEffects)) {
        return false;
      }
    }
    if (
      def.rest &&
      !isCacheableStaticZodSchema(def.rest, seen, guards, disallowEffects, seenNoEffects)
    ) {
      return false;
    }
    return true;
  }
  if (typeName === 'ZodRecord') {
    if (
      def.keyType &&
      !isCacheableStaticZodSchema(def.keyType, seen, guards, disallowEffects, seenNoEffects)
    ) {
      return false;
    }
    return isCacheableStaticZodSchema(def.valueType, seen, guards, disallowEffects, seenNoEffects);
  }
  if (typeName === 'ZodMap') {
    return (
      isCacheableStaticZodSchema(def.keyType, seen, guards, disallowEffects, seenNoEffects) &&
      isCacheableStaticZodSchema(def.valueType, seen, guards, disallowEffects, seenNoEffects)
    );
  }
  if (typeName === 'ZodSet') {
    return isCacheableStaticZodSchema(def.valueType, seen, guards, disallowEffects, seenNoEffects);
  }
  if (typeName === 'ZodUnion' || typeName === 'ZodDiscriminatedUnion') {
    const options = Array.isArray(def.options) ? def.options : [];
    guards.arrayGuards.push({ source: options, expectedItems: [...options] });
    for (const opt of options) {
      if (!isCacheableStaticZodSchema(opt, seen, guards, disallowEffects, seenNoEffects)) {
        return false;
      }
    }
    return true;
  }
  if (typeName === 'ZodIntersection') {
    return (
      isCacheableStaticZodSchema(def.left, seen, guards, disallowEffects, seenNoEffects) &&
      isCacheableStaticZodSchema(def.right, seen, guards, disallowEffects, seenNoEffects)
    );
  }
  if (typeName === 'ZodPipeline') {
    // Disallow refinements inside `def.out` because `def.in` (e.g. `z.coerce.string()`)
    // can coerce `undefined` into a concrete value that reaches `def.out`'s refinement
    // during `safeParse(undefined)` / `.isOptional()`. Track visited nodes separately
    // per mode (`seenNoEffects`) so a shared refinement already visited outside a pipeline
    // is still rejected when reached through `def.out`.
    return (
      isCacheableStaticZodSchema(def.in, seen, guards, disallowEffects, seenNoEffects) &&
      isCacheableStaticZodSchema(def.out, seen, guards, true, seenNoEffects)
    );
  }
  return true;
}

export function areStaticZodSchemaGuardsValid(guards: StaticZodSchemaGuards): boolean {
  for (const guard of guards.liveValues ?? []) {
    try {
      if (!Object.is(guard.read(), guard.value)) return false;
    } catch {
      return false;
    }
  }
  for (const guard of guards.shapeGuards) {
    if (guard.def.shape !== guard.shapeFn) return false;
    let shape: unknown;
    try {
      shape = guard.shapeFn();
    } catch {
      return false;
    }
    if (!shape || typeof shape !== 'object') return false;
    const proto = Object.getPrototypeOf(shape);
    if (proto !== Object.prototype && proto !== null) return false;
    if (Object.getOwnPropertySymbols(shape).length > 0) return false;
    const keys = Object.keys(shape);
    if (keys.length !== guard.expectedFields.length) return false;
    for (let i = 0; i < keys.length; i += 1) {
      const pair = guard.expectedFields[i];
      if (!pair || keys[i] !== pair[0]) return false;
      const desc = Object.getOwnPropertyDescriptor(shape, pair[0]);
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
  for (const guard of guards.arrayGuards) {
    if (guard.source.length !== guard.expectedItems.length) return false;
    for (let i = 0; i < guard.expectedItems.length; i += 1) {
      if (!Object.is(guard.source[i], guard.expectedItems[i])) return false;
    }
  }
  for (const guard of guards.recordGuards) {
    const keys = Object.keys(guard.source);
    if (keys.length !== guard.expectedEntries.length) return false;
    for (let i = 0; i < keys.length; i += 1) {
      const pair = guard.expectedEntries[i];
      if (!pair || keys[i] !== pair[0]) return false;
      const desc = Object.getOwnPropertyDescriptor(guard.source, pair[0]);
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
  for (const guard of guards.effectGuards) {
    if (guard.def.effect !== guard.effect) return false;
    const desc = Object.getOwnPropertyDescriptor(guard.effect, 'type');
    if (!desc || desc.get !== undefined || desc.set !== undefined || desc.value !== 'refinement') {
      return false;
    }
  }
  return true;
}

/**
 * Deeply clone a plain JSON-Schema-compatible value so callers get a fresh mutable
 * copy without ever freezing application-owned values or skipping properties named
 * `_def` / `safeParse`. A value of another kind (a `Date` in a `.default()`) is kept as it
 * is, since only its own `toJSON()` knows how it is written.
 */
export function cloneJsonValue<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    const out = new Array<unknown>(value.length);
    for (let i = 0; i < value.length; i += 1) {
      out[i] = cloneJsonValue(value[i]);
    }
    return out as unknown as T;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  const src = value as Record<string, unknown>;
  const keys = Object.keys(src);
  const out: Record<string, unknown> = {};
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i] as string;
    const child = cloneJsonValue(src[key]);
    if (key === '__proto__') {
      Object.defineProperty(out, key, {
        value: child,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    } else {
      out[key] = child;
    }
  }
  return out as T;
}

export function canCacheZodSchemas(
  schemas: readonly (z.ZodTypeAny | undefined)[],
): StaticZodSchemaGuards | null {
  const guards = createStaticZodSchemaGuards();
  const seen = new Set<unknown>();
  const seenNoEffects = new Set<unknown>();
  for (const schema of schemas) {
    if (schema === undefined) continue;
    if (!isCacheableStaticZodSchema(schema, seen, guards, false, seenNoEffects)) {
      return null;
    }
  }
  return guards;
}

type LiveValueGuard = { read: () => unknown; value: unknown };

/**
 * Collect what application code below `schema` contributes to its conversion, with the value
 * now: every `.default()`, and whether a refinement makes its field optional.
 */
function collectLiveValues(schema: unknown, seen: Set<unknown>, found: LiveValueGuard[]): void {
  if (schema === null || typeof schema !== 'object' || seen.has(schema)) return;
  seen.add(schema);
  if (Array.isArray(schema) || schema instanceof Map) {
    for (const item of schema.values()) collectLiveValues(item, seen, found);
    return;
  }
  const def = (schema as { _def?: Record<string, unknown> })._def;
  if (def === undefined || def === null || typeof def !== 'object') return;
  if (def.typeName === 'ZodDefault' && typeof def.defaultValue === 'function') {
    const read = def.defaultValue as () => unknown;
    found.push({ read, value: read() });
  }
  for (const [key, value] of Object.entries(def)) {
    const isSchemaGetter = typeof value === 'function' && (key === 'shape' || key === 'getter');
    const child: unknown = isSchemaGetter ? value() : value;
    if (key === 'shape' && child !== null && typeof child === 'object') {
      for (const field of Object.values(child)) {
        if (!isDefinitelyNonOptional(field)) {
          const read = () => (field as z.ZodTypeAny).isOptional();
          found.push({ read, value: read() });
        }
        collectLiveValues(field, seen, found);
      }
    } else {
      collectLiveValues(child, seen, found);
    }
  }
}

/**
 * Guards for reusing the conversion of `schemas`, or `null` when it has to be repeated. A
 * conversion contains values an application may compute per call (a tenant or a date in a
 * `.default()`): it is reused only while they are the same. Other later changes to a
 * schema that cannot be tracked (`.extend()`, effects...) are not noticed.
 */
export function guardsForReuse(
  schemas: readonly (z.ZodTypeAny | undefined)[],
): StaticZodSchemaGuards | null {
  const guards = canCacheZodSchemas(schemas);
  if (guards !== null) return guards;
  try {
    const liveValues: LiveValueGuard[] = [];
    const seen = new Set<unknown>();
    for (const schema of schemas) collectLiveValues(schema, seen, liveValues);
    return { ...createStaticZodSchemaGuards(), liveValues };
  } catch {
    return null; // a shape that is not ready yet, or throws
  }
}

const frozenDataObjectCache = new WeakSet<object>();

/**
 * Returns true when `value` is either non-object/nullish primitive or a frozen plain
 * object/array (rejecting functions, classes, and custom prototypes that could host
 * static or inherited getters) whose own properties are all non-accessor data descriptors.
 */
export function isFrozenDataObject(value: unknown): boolean {
  if (typeof value === 'function') {
    return false;
  }
  if (value === undefined || value === null || typeof value !== 'object') {
    return true;
  }
  const obj = value as object;
  if (frozenDataObjectCache.has(obj)) {
    return true;
  }
  if (!Object.isFrozen(obj)) {
    return false;
  }
  const proto = Object.getPrototypeOf(obj);
  if (Array.isArray(obj)) {
    if (proto !== Array.prototype) return false;
  } else if (proto !== Object.prototype && proto !== null) {
    return false;
  }
  for (const key of Object.getOwnPropertyNames(obj)) {
    const desc = Object.getOwnPropertyDescriptor(obj, key);
    if (desc && (desc.get !== undefined || desc.set !== undefined)) {
      return false;
    }
  }
  for (const sym of Object.getOwnPropertySymbols(obj)) {
    const desc = Object.getOwnPropertyDescriptor(obj, sym);
    if (desc && (desc.get !== undefined || desc.set !== undefined)) {
      return false;
    }
  }
  frozenDataObjectCache.add(obj);
  return true;
}
