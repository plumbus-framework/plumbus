import { z } from 'zod';

/**
 * What a conversion of a Zod schema to JSON Schema depended on, as checks that each of it is
 * still the same. Opaque: made by `canCacheZodSchemas` / `guardsForReuse`, read by
 * `areStaticZodSchemaGuardsValid`.
 */
export interface StaticZodSchemaGuards {
  readonly checks: ReadonlyArray<() => boolean>;
}

type Definition = { readonly type?: string } & Record<string, unknown>;
type Fields = Readonly<Record<string, unknown>>;

interface ZodInternals {
  readonly def?: Definition;
  readonly innerType?: unknown;
  /** An application's own conversion, which can answer differently each time. */
  readonly toJSONSchema?: unknown;
}

/** The `def` keys that hold a schema's child schemas (one, or a list). Other types are refused. */
const CHILD_KEYS: Readonly<Record<string, readonly string[]>> = {
  any: [],
  array: ['element'],
  bigint: [],
  boolean: [],
  catch: ['innerType'],
  custom: [],
  date: [],
  default: ['innerType'],
  enum: [],
  file: [],
  function: ['input', 'output'],
  int: [],
  intersection: ['left', 'right'],
  lazy: [],
  literal: [],
  map: ['keyType', 'valueType'],
  nan: [],
  never: [],
  nonoptional: ['innerType'],
  null: [],
  nullable: ['innerType'],
  number: [],
  object: ['catchall'],
  optional: ['innerType'],
  pipe: ['in', 'out'],
  prefault: ['innerType'],
  promise: ['innerType'],
  readonly: ['innerType'],
  record: ['keyType', 'valueType'],
  set: ['valueType'],
  string: [],
  success: ['innerType'],
  symbol: [],
  template_literal: [],
  transform: [],
  tuple: ['items', 'rest'],
  undefined: [],
  union: ['options'],
  unknown: [],
  void: [],
};

function sameFields(current: unknown, expected: Fields | undefined): boolean {
  if (current === expected) return true;
  if (typeof current !== 'object' || current === null || expected === undefined) return false;
  const keys = Object.keys(current);
  const expectedKeys = Object.keys(expected);
  return (
    keys.length === expectedKeys.length &&
    keys.every(
      (key, index) =>
        key === expectedKeys[index] && Object.is((current as Fields)[key], expected[key]),
    )
  );
}

function sameItems(current: unknown, expected: readonly unknown[]): boolean {
  return (
    Array.isArray(current) &&
    current.length === expected.length &&
    expected.every((item, index) => Object.is(current[index], item))
  );
}

/** Zod runs the callback of a `.catch()` while converting, and only notices whether it throws. */
function catchThrows(def: Definition): boolean {
  try {
    (def.catchValue as (ctx: unknown) => unknown)(undefined);
    return false;
  } catch {
    return true;
  }
}

/**
 * Collect the guards of `schema` and everything below it; `false` when its conversion must not
 * be reused. `live` also accepts what application code computes (a `.default()`, `.catch()` or
 * `z.lazy()`), guarded by its value now.
 *
 * zod 4 answers structurally: refinements and transforms do not run during a conversion, and an
 * object's shape (getters included) is resolved once.
 */
function collectGuards(
  schema: unknown,
  live: boolean,
  seen: Set<unknown>,
  checks: Array<() => boolean>,
): boolean {
  if (seen.has(schema)) return true;
  seen.add(schema);
  const internals = (schema as { _zod?: ZodInternals } | null | undefined)?._zod;
  const def = internals?.def;
  const childKeys = Object.hasOwn(CHILD_KEYS, def?.type ?? '')
    ? CHILD_KEYS[def?.type ?? '']
    : undefined;
  if (!internals || !def || !childKeys || internals.toJSONSchema !== undefined) return false;

  // Descriptions and titles live in a registry, where `.register()` can change them later.
  const node = schema as z.ZodType;
  const metadata = z.globalRegistry.get(node) as Fields | undefined;
  const expectedMetadata = metadata && { ...metadata };
  checks.push(() => sameFields(z.globalRegistry.get(node), expectedMetadata));

  const children: unknown[] = [];
  for (const key of childKeys) {
    const child = def[key];
    if (Array.isArray(child)) {
      const expected = [...child];
      checks.push(() => sameItems(def[key], expected));
      children.push(...expected);
    } else if (child !== undefined && child !== null) {
      children.push(child);
    }
  }

  switch (def.type) {
    case 'object': {
      const expected = { ...(def.shape as Fields) };
      checks.push(() => sameFields(def.shape, expected));
      children.push(...Object.values(expected));
      break;
    }
    case 'enum': {
      const expected = { ...(def.entries as Fields) };
      checks.push(() => sameFields(def.entries, expected));
      break;
    }
    case 'literal': {
      const expected = [...(def.values as unknown[])];
      checks.push(() => sameItems(def.values, expected));
      break;
    }
    case 'default':
    case 'prefault': {
      if (!live) return false;
      // The conversion writes the default as JSON; `defaultValue` is a new copy at each read.
      const expected = JSON.stringify(def.defaultValue);
      checks.push(() => JSON.stringify(def.defaultValue) === expected);
      break;
    }
    case 'catch': {
      if (!live) return false;
      const expected = catchThrows(def);
      checks.push(() => catchThrows(def) === expected);
      break;
    }
    case 'lazy': {
      if (!live) return false;
      const getter = def.getter as () => unknown;
      const expected = getter();
      checks.push(() => getter() === expected);
      children.push(internals.innerType, expected);
      break;
    }
  }
  return children.every((child) => collectGuards(child, live, seen, checks));
}

function guardsOf(
  schemas: readonly (z.ZodType | undefined)[],
  live: boolean,
): StaticZodSchemaGuards | null {
  const checks: Array<() => boolean> = [];
  const seen = new Set<unknown>();
  try {
    for (const schema of schemas) {
      if (schema !== undefined && !collectGuards(schema, live, seen, checks)) return null;
    }
  } catch {
    return null; // a shape that is not ready yet, or a callback that throws
  }
  return { checks };
}

/**
 * Guards for reusing the conversion of `schemas`, or `null` when one of them contains anything
 * application code computes (`.default()`, `.catch()`, `z.lazy()`).
 */
export function canCacheZodSchemas(
  schemas: readonly (z.ZodType | undefined)[],
): StaticZodSchemaGuards | null {
  return guardsOf(schemas, false);
}

/**
 * Guards for reusing the conversion of `schemas`, or `null` when it has to be repeated. Values an
 * application may compute per call (a tenant or a date in a `.default()`) are allowed: the
 * conversion is reused only while they are the same. In-place edits of a schema's checks are not
 * noticed.
 */
export function guardsForReuse(
  schemas: readonly (z.ZodType | undefined)[],
): StaticZodSchemaGuards | null {
  return guardsOf(schemas, true);
}

export function areStaticZodSchemaGuardsValid(guards: StaticZodSchemaGuards): boolean {
  try {
    return guards.checks.every((check) => check());
  } catch {
    return false;
  }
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
