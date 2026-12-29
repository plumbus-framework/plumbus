import { z } from 'zod';

const ZOD_STATIC_DEFAULT_SOURCE = z.literal(0).default(0)._def.defaultValue.toString();

/**
 * Live structural guards recorded when validating that a Zod schema is static
 * enough to cache its converted JSON Schema safely.
 */
export interface StaticZodSchemaGuards {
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
  defaultGuards: Array<{
    def: Record<string, unknown>;
    defaultFn: () => unknown;
    expectedValue: unknown;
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
    defaultGuards: [],
    effectGuards: [],
  };
}

/**
 * Returns true only when `schema` is composed solely of static Zod primitives and
 * containers whose JSON Schema output is pure JSON (no dynamic `.default()`,
 * `.catch()`, `.lazy()`, `.transform()` / `.preprocess()`, `.promise()`, or
 * accessor-backed shapes). Static primitive `.default(val)` and `.refine()` /
 * `.superRefine()` wrappers are cached with live guards so mutations or changing
 * values invalidate cached entries automatically.
 */
export function isCacheableStaticZodSchema(
  schema: unknown,
  seen: Set<unknown>,
  guards: StaticZodSchemaGuards,
): boolean {
  if (!schema || typeof schema !== 'object') return false;
  if (seen.has(schema)) return true;
  seen.add(schema);
  const def = (schema as { _def?: Record<string, unknown> })._def;
  if (!def || typeof def !== 'object') return false;
  const typeName = def.typeName;
  if (typeName === 'ZodLazy' || typeName === 'ZodCatch' || typeName === 'ZodPromise') {
    return false;
  }
  if (typeName === 'ZodDefault') {
    if (!isCacheableStaticZodSchema(def.innerType, seen, guards)) return false;
    const defaultFn = def.defaultValue;
    if (typeof defaultFn !== 'function') return false;
    if (defaultFn.toString() !== ZOD_STATIC_DEFAULT_SOURCE) return false;
    let val: unknown;
    try {
      val = (defaultFn as () => unknown)();
    } catch {
      return false;
    }
    if (
      val !== null &&
      val !== undefined &&
      typeof val !== 'string' &&
      typeof val !== 'number' &&
      typeof val !== 'boolean'
    ) {
      return false;
    }
    guards.defaultGuards.push({
      def,
      defaultFn: defaultFn as () => unknown,
      expectedValue: val,
    });
    return true;
  }
  if (typeName === 'ZodEffects') {
    const effect = def.effect as Record<string, unknown> | undefined;
    if (!effect || typeof effect !== 'object') return false;
    const desc = Object.getOwnPropertyDescriptor(effect, 'type');
    if (!desc || desc.get !== undefined || desc.set !== undefined || desc.value !== 'refinement') {
      return false;
    }
    guards.effectGuards.push({ def, effect });
    return isCacheableStaticZodSchema(def.schema, seen, guards);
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
      if (!isCacheableStaticZodSchema(desc.value, seen, guards)) return false;
    }
    guards.shapeGuards.push({ def, shapeFn: shapeFn as () => unknown, expectedFields });
    if (def.catchall && !isCacheableStaticZodSchema(def.catchall, seen, guards)) return false;
    return true;
  }
  if (typeName === 'ZodArray') {
    return isCacheableStaticZodSchema(def.type, seen, guards);
  }
  if (
    typeName === 'ZodOptional' ||
    typeName === 'ZodNullable' ||
    typeName === 'ZodBranded' ||
    typeName === 'ZodReadonly'
  ) {
    return isCacheableStaticZodSchema(def.innerType ?? def.type, seen, guards);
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
      if (!isCacheableStaticZodSchema(item, seen, guards)) return false;
    }
    if (def.rest && !isCacheableStaticZodSchema(def.rest, seen, guards)) return false;
    return true;
  }
  if (typeName === 'ZodRecord') {
    if (def.keyType && !isCacheableStaticZodSchema(def.keyType, seen, guards)) return false;
    return isCacheableStaticZodSchema(def.valueType, seen, guards);
  }
  if (typeName === 'ZodMap') {
    return (
      isCacheableStaticZodSchema(def.keyType, seen, guards) &&
      isCacheableStaticZodSchema(def.valueType, seen, guards)
    );
  }
  if (typeName === 'ZodSet') {
    return isCacheableStaticZodSchema(def.valueType, seen, guards);
  }
  if (typeName === 'ZodUnion' || typeName === 'ZodDiscriminatedUnion') {
    const options = Array.isArray(def.options) ? def.options : [];
    guards.arrayGuards.push({ source: options, expectedItems: [...options] });
    for (const opt of options) {
      if (!isCacheableStaticZodSchema(opt, seen, guards)) return false;
    }
    return true;
  }
  if (typeName === 'ZodIntersection') {
    return (
      isCacheableStaticZodSchema(def.left, seen, guards) &&
      isCacheableStaticZodSchema(def.right, seen, guards)
    );
  }
  if (typeName === 'ZodPipeline') {
    return (
      isCacheableStaticZodSchema(def.in, seen, guards) &&
      isCacheableStaticZodSchema(def.out, seen, guards)
    );
  }
  return true;
}

export function areStaticZodSchemaGuardsValid(guards: StaticZodSchemaGuards): boolean {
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
  for (const guard of guards.defaultGuards) {
    if (guard.def.defaultValue !== guard.defaultFn) return false;
    let val: unknown;
    try {
      val = guard.defaultFn();
    } catch {
      return false;
    }
    if (!Object.is(val, guard.expectedValue)) return false;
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
 * `_def` / `safeParse`.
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
  const src = value as Record<string, unknown>;
  const keys = Object.keys(src);
  const out: Record<string, unknown> = {};
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i] as string;
    out[key] = cloneJsonValue(src[key]);
  }
  return out as T;
}

export function canCacheZodSchemas(
  schemas: readonly (z.ZodTypeAny | undefined)[],
): StaticZodSchemaGuards | null {
  const guards = createStaticZodSchemaGuards();
  const seen = new Set<unknown>();
  for (const schema of schemas) {
    if (schema === undefined) continue;
    if (!isCacheableStaticZodSchema(schema, seen, guards)) {
      return null;
    }
  }
  return guards;
}

const frozenDataObjectCache = new WeakSet<object>();

/**
 * Returns true when `value` is either non-object/nullish or a frozen plain object/array
 * (no custom prototypes that could host inherited getters) whose own properties are all
 * non-accessor data descriptors (no getter/setter traps).
 */
export function isFrozenDataObject(value: unknown): boolean {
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
