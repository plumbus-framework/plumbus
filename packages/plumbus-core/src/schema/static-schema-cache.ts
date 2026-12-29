import { z } from 'zod';

const ZOD_STATIC_DEFAULT_SOURCE = Function.prototype.toString.call(
  z.literal(0).default(0)._def.defaultValue,
);
const UNINITIALIZED_DEFAULT = Symbol('uninitialized-default');

function isStaticPrimitiveDefault(val: unknown): boolean {
  return (
    val === null ||
    val === undefined ||
    typeof val === 'string' ||
    typeof val === 'number' ||
    typeof val === 'boolean'
  );
}

/**
 * Structurally true only when `schema` is guaranteed to reject `undefined` without
 * invoking any user-defined callbacks. When a `.refine()` / `.superRefine()` wraps
 * such a schema, Zod's `.isOptional()` / `.safeParse(undefined)` short-circuits before
 * executing the refinement callback, so JSON Schema generation never depends on the
 * refinement closure.
 */
function isDefinitelyNonOptional(schema: unknown, seen = new Set<unknown>()): boolean {
  if (!schema || typeof schema !== 'object') return false;
  if (seen.has(schema)) return false;
  seen.add(schema);
  const def = (schema as { _def?: Record<string, unknown> })._def;
  if (!def || typeof def !== 'object') return false;
  switch (def.typeName) {
    case 'ZodObject':
    case 'ZodString':
    case 'ZodNumber':
    case 'ZodBoolean':
    case 'ZodBigInt':
    case 'ZodDate':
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
    const desc = Object.getOwnPropertyDescriptor(def, 'defaultValue');
    if (!desc || !desc.writable || desc.get !== undefined || desc.set !== undefined) return false;
    if (Function.prototype.toString.call(defaultFn) !== ZOD_STATIC_DEFAULT_SOURCE) return false;
    // Do NOT invoke `defaultFn` here — capture its return value passively during the
    // synchronous schema conversion via `captureStaticDefaultGuards()` so dynamic
    // callbacks that happen to share the source string never incur extra calls.
    guards.defaultGuards.push({
      def,
      defaultFn: defaultFn as () => unknown,
      expectedValue: UNINITIALIZED_DEFAULT,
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
    // Only cache refinements whose inner schema structurally rejects `undefined`:
    // `zod-to-json-schema` calls `.isOptional()` (`safeParse(undefined)`), which invokes
    // the refinement callback whenever the inner schema accepts `undefined`.
    if (!isDefinitelyNonOptional(def.schema)) {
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
    if (guard.expectedValue === UNINITIALIZED_DEFAULT) return false;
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

/**
 * Runs a synchronous schema conversion while passively recording the values returned by
 * any guarded `ZodDefault` wrappers (without adding extra invocations). Returns `cacheable`
 * only when every guarded default returned a consistent static primitive value.
 */
export function runWithStaticSchemaCapture<T>(
  guards: StaticZodSchemaGuards | null,
  convert: () => T,
): { result: T; cacheable: boolean } {
  if (guards === null || guards.defaultGuards.length === 0) {
    return { result: convert(), cacheable: guards !== null };
  }
  let cacheable = true;
  const originals: Array<{ def: Record<string, unknown>; fn: () => unknown }> = [];
  for (const guard of guards.defaultGuards) {
    const def = guard.def;
    const fn = guard.defaultFn;
    let observed = false;
    let firstValue: unknown = UNINITIALIZED_DEFAULT;
    originals.push({ def, fn });
    def.defaultValue = () => {
      const val = fn();
      if (!isStaticPrimitiveDefault(val)) {
        cacheable = false;
      } else if (!observed) {
        observed = true;
        firstValue = val;
        guard.expectedValue = val;
      } else if (!Object.is(val, firstValue)) {
        cacheable = false;
      }
      return val;
    };
  }
  try {
    const result = convert();
    if (cacheable) {
      for (const guard of guards.defaultGuards) {
        if (guard.expectedValue === UNINITIALIZED_DEFAULT) {
          cacheable = false;
          break;
        }
      }
    }
    return { result, cacheable };
  } finally {
    for (let i = originals.length - 1; i >= 0; i -= 1) {
      const entry = originals[i];
      if (entry) entry.def.defaultValue = entry.fn;
    }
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
