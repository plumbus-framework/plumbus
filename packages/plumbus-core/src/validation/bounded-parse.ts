import { z } from 'zod';

/**
 * Validation that bounds collections before zod walks them (GHSA-mrhx-c7xc-m3w5).
 *
 * zod 3 checked an array's `.max()` / `.length()` first, but only marked the result failed and
 * then parsed every element anyway, building one issue per bad element: a 4 MB JSON array of two
 * million junk values costs ~530 MB and ~1.8 s before the `too_big` issue is reported. zod 4.6.6
 * fixed the bounded case only; an array with no limit is walked in full in every version.
 *
 * {@link safeParseBounded} runs one allocation-free pass over the value first, guided by a check
 * compiled once per schema, and refuses before zod sees the elements when:
 *
 * - an array is longer than its schema's `.max()` or `.length()`;
 * - an array the schema puts no limit on, or that sits where the schema cannot be followed (a
 *   union, `z.any()`, a lazy schema), is longer than {@link resolveInputArrayMaxItems}
 *   (`PLUMBUS_INPUT_ARRAY_MAX_ITEMS`, default 10 000). A declared `.max()` always wins over it.
 *
 * The refusal is an ordinary `ZodError` with one `too_big` issue at the array's path, so every
 * caller answers it the way it answers any other invalid input.
 */

export const DEFAULT_INPUT_ARRAY_MAX_ITEMS = 10_000;
const MAX_DEPTH = 64;

/** The limit for arrays a schema does not bound: `PLUMBUS_INPUT_ARRAY_MAX_ITEMS`, else 10 000. */
export function resolveInputArrayMaxItems(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.PLUMBUS_INPUT_ARRAY_MAX_ITEMS?.trim();
  if (!raw) return DEFAULT_INPUT_ARRAY_MAX_ITEMS;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`PLUMBUS_INPUT_ARRAY_MAX_ITEMS must be a positive integer, got "${raw}"`);
  }
  return value;
}

export interface CollectionBoundViolation {
  readonly path: (string | number)[];
  readonly maximum: number;
  readonly exact: boolean;
}

type Def = { type?: string; checks?: unknown[] } & Record<string, unknown>;

function defOf(schema: unknown): Def | undefined {
  return (schema as { _zod?: { def?: Def } } | null | undefined)?._zod?.def;
}

/** The `max_length` / `length_equals` bound a zod 4 array declares, if any. */
function arrayBound(def: Def): { maximum: number; exact: boolean } | undefined {
  let found: { maximum: number; exact: boolean } | undefined;
  for (const check of def.checks ?? []) {
    const checkDef = defOf(check) as
      | { check?: string; maximum?: number; length?: number }
      | undefined;
    if (checkDef?.check === 'length_equals' && typeof checkDef.length === 'number') {
      return { maximum: checkDef.length, exact: true };
    }
    if (checkDef?.check === 'max_length' && typeof checkDef.maximum === 'number') {
      if (!found || checkDef.maximum < found.maximum)
        found = { maximum: checkDef.maximum, exact: false };
    }
  }
  return found;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Finds the first over-long array in a value; the path is filled in while unwinding. */
type BoundCheck = (value: unknown, bound: LazyLimit, depth: number) => Violation | undefined;

interface Violation {
  /** Keys from the array up to the root (reversed). */
  readonly reversedPath: (string | number)[];
  readonly maximum: number;
  readonly exact: boolean;
}

/** The default limit, read from the environment only when an array without its own bound is met. */
class LazyLimit {
  #value: number | undefined;
  constructor(value?: number) {
    this.#value = value;
  }
  get value(): number {
    this.#value ??= resolveInputArrayMaxItems();
    return this.#value;
  }
}

function violationAt(maximum: number, exact: boolean): Violation {
  return { reversedPath: [], maximum, exact };
}

function under(found: Violation, key: string | number): Violation {
  found.reversedPath.push(key);
  return found;
}

/** Every array in `value` against the default limit, with no schema to follow. */
function walkUnguided(value: unknown, bound: LazyLimit, depth: number): Violation | undefined {
  if (depth > MAX_DEPTH || value === null || typeof value !== 'object') return undefined;
  // A Buffer or typed array holds only numbers; walking it would visit every byte.
  if (ArrayBuffer.isView(value)) return undefined;
  if (Array.isArray(value)) {
    if (value.length > bound.value) return violationAt(bound.value, false);
    for (let i = 0; i < value.length; i++) {
      const item = value[i];
      if (item !== null && typeof item === 'object') {
        const found = walkUnguided(item, bound, depth + 1);
        if (found) return under(found, i);
      }
    }
    return undefined;
  }
  const obj = value as Record<string, unknown>;
  for (const key in obj) {
    if (!Object.hasOwn(obj, key)) continue;
    const child = obj[key];
    if (child !== null && typeof child === 'object') {
      const found = walkUnguided(child, bound, depth + 1);
      if (found) return under(found, key);
    }
  }
  return undefined;
}

/** The check of a schema that can never hold an array. */
const NOTHING_TO_CHECK: BoundCheck = () => undefined;

/**
 * One compiled check per schema. A schema is read once, on its first use, as zod 4 itself does:
 * following it again for every value cost several times more than zod's own parse.
 */
const compiledChecks = new WeakMap<object, BoundCheck>();

function checkFor(schema: unknown): BoundCheck {
  if (typeof schema !== 'object' || schema === null) return walkUnguided;
  const known = compiledChecks.get(schema);
  if (known) return known;
  // Children are compiled when a value first reaches them, so a schema that refers to itself
  // through a getter ends here.
  const compiled = compileCheck(schema);
  compiledChecks.set(schema, compiled);
  return compiled;
}

/** Reads a child schema on first use and keeps its check. */
function lazyCheck(read: () => unknown): () => BoundCheck {
  let check: BoundCheck | undefined;
  return () => {
    check ??= checkFor(read());
    return check;
  };
}

/** Whether `schema` can never hold an array (its wrappers opened). */
function isScalar(schema: unknown): boolean {
  return checkFor(schema) === NOTHING_TO_CHECK;
}

/** The checks of an object's fields, by name. A getter is read for every value, as zod does. */
function fieldChecks(shape: Record<string, unknown>): (key: string) => BoundCheck | undefined {
  const checks = new Map<string, BoundCheck>();
  return (key) => {
    const known = checks.get(key);
    if (known) return known;
    const property = Object.getOwnPropertyDescriptor(shape, key);
    if (!property) return undefined;
    if (property.get) return checkOfField(shape[key]);
    const check = checkOfField(property.value);
    checks.set(key, check);
    return check;
  };
}

function checkOfField(schema: unknown): BoundCheck {
  return schema === undefined || defOf(schema)?.type === 'never' ? walkUnguided : checkFor(schema);
}

function compileCheck(schema: unknown): BoundCheck {
  const def = defOf(schema);
  switch (def?.type) {
    case 'optional':
    case 'nullable':
    case 'default':
    case 'prefault':
    case 'nonoptional':
    case 'catch':
    case 'readonly':
      return checkFor(def.innerType);
    case 'pipe':
      return checkFor(def.in);
    case 'array': {
      const own = arrayBound(def);
      const element = lazyCheck(() => def.element);
      return (value, bound, depth) => {
        if (depth > MAX_DEPTH || !Array.isArray(value)) return undefined;
        if (value.length > (own ? own.maximum : bound.value)) {
          return violationAt(own ? own.maximum : bound.value, own?.exact ?? false);
        }
        if (value.length === 0) return undefined;
        const check = element();
        if (check === NOTHING_TO_CHECK) return undefined;
        for (let i = 0; i < value.length; i++) {
          const item = value[i];
          if (item === null || typeof item !== 'object') continue;
          const found = check(item, bound, depth + 1);
          if (found) return under(found, i);
        }
        return undefined;
      };
    }
    case 'object': {
      const fieldCheck = fieldChecks((def.shape ?? {}) as Record<string, unknown>);
      const rest = lazyCheck(() => def.catchall);
      const unknownKeys = (): BoundCheck =>
        def.catchall === undefined || defOf(def.catchall)?.type === 'never' ? walkUnguided : rest();
      return (value, bound, depth) => {
        if (depth > MAX_DEPTH || !isPlainObject(value)) return undefined;
        for (const key in value) {
          if (!Object.hasOwn(value, key)) continue;
          const child = value[key];
          if (child === null || typeof child !== 'object') continue;
          const check = fieldCheck(key) ?? unknownKeys();
          const found = check(child, bound, depth + 1);
          if (found) return under(found, key);
        }
        return undefined;
      };
    }
    case 'record': {
      if (isScalar(def.valueType)) return NOTHING_TO_CHECK;
      const valueCheck = lazyCheck(() => def.valueType);
      return (value, bound, depth) => {
        if (depth > MAX_DEPTH || !isPlainObject(value)) return undefined;
        for (const key in value) {
          if (!Object.hasOwn(value, key)) continue;
          const child = value[key];
          if (child === null || typeof child !== 'object') continue;
          const found = valueCheck()(child, bound, depth + 1);
          if (found) return under(found, key);
        }
        return undefined;
      };
    }
    case 'tuple': {
      const items = ((def.items as unknown[]) ?? []).map((item) => lazyCheck(() => item));
      const rest = def.rest === null ? undefined : lazyCheck(() => def.rest);
      return (value, bound, depth) => {
        if (depth > MAX_DEPTH || !Array.isArray(value)) return undefined;
        // zod reports a too_big here itself and walks nothing past the tuple: bounded.
        if (!rest && value.length > items.length) return undefined;
        if (value.length > items.length && value.length > items.length + bound.value) {
          return violationAt(items.length + bound.value, false);
        }
        for (let i = 0; i < value.length; i++) {
          const item = value[i];
          if (item === null || typeof item !== 'object') continue;
          const found = (items[i] ?? rest)?.()(item, bound, depth + 1);
          if (found) return under(found, i);
        }
        return undefined;
      };
    }
    case 'intersection': {
      const left = lazyCheck(() => def.left);
      const right = lazyCheck(() => def.right);
      return (value, bound, depth) =>
        depth > MAX_DEPTH
          ? undefined
          : (left()(value, bound, depth + 1) ?? right()(value, bound, depth + 1));
    }
    case 'string':
    case 'number':
    case 'int':
    case 'bigint':
    case 'boolean':
    case 'date':
    case 'literal':
    case 'enum':
    case 'null':
    case 'undefined':
    case 'nan':
    case 'template_literal':
      return NOTHING_TO_CHECK;
    default:
      // Unions, `any`, `unknown`, lazy schemas, sets, maps, custom: the schema cannot be followed
      // here, so every array inside gets the default limit.
      return walkUnguided;
  }
}

/**
 * The first array in `value` that is over its bound, following `schema` where it can and
 * falling back to the default limit where it cannot. Never throws for a value, whatever it holds,
 * and never allocates per element. `path` is where `value` sits in a larger input.
 */
export function findCollectionBoundViolation(
  schema: unknown,
  value: unknown,
  limit?: number,
  path: readonly (string | number)[] = [],
  depth = 0,
): CollectionBoundViolation | undefined {
  const found = checkFor(schema)(value, new LazyLimit(limit), depth);
  if (!found) return undefined;
  return {
    path: [...path, ...found.reversedPath.reverse()],
    maximum: found.maximum,
    exact: found.exact,
  };
}

/** `schema.safeParse(value)`, refusing an over-long array first (see the module comment). */
export function safeParseBounded<S extends z.ZodType>(
  schema: S,
  value: unknown,
  limit?: number,
): z.ZodSafeParseResult<z.output<S>> {
  const violation = findCollectionBoundViolation(schema, value, limit);
  if (violation) {
    return {
      success: false,
      error: new z.ZodError([
        {
          code: 'too_big',
          origin: 'array',
          maximum: violation.maximum,
          inclusive: true,
          ...(violation.exact ? { exact: true } : {}),
          path: violation.path,
          message: violation.exact
            ? `Too big: expected array to have exactly ${violation.maximum} items`
            : `Too big: expected array to have <=${violation.maximum} items`,
        },
      ]) as z.ZodError<z.output<S>>,
    };
  }
  return schema.safeParse(value) as z.ZodSafeParseResult<z.output<S>>;
}
