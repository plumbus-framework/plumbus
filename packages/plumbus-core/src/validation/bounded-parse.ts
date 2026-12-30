import { z } from 'zod';

/**
 * Validation that bounds collections before zod walks them (GHSA-mrhx-c7xc-m3w5).
 *
 * zod 3 checked an array's `.max()` / `.length()` first, but only marked the result failed and
 * then parsed every element anyway, building one issue per bad element: a 4 MB JSON array of two
 * million junk values costs ~530 MB and ~1.8 s before the `too_big` issue is reported. zod 4.6.6
 * fixed the bounded case only; an array with no limit is walked in full in every version.
 *
 * {@link safeParseBounded} runs one allocation-free pass over the value first, guided by the
 * schema, and refuses before zod sees the elements when:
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

/** True when `schema` (unwrapping transparent wrappers) can never contain an array. */
function isScalarLeafSchema(schema: unknown, depth = 0): boolean {
  if (depth > MAX_DEPTH) return false;
  const def = defOf(schema);
  switch (def?.type) {
    case 'optional':
    case 'nullable':
    case 'default':
    case 'prefault':
    case 'nonoptional':
    case 'catch':
    case 'readonly':
      return isScalarLeafSchema(def.innerType, depth + 1);
    case 'pipe':
      return isScalarLeafSchema(def.in, depth + 1);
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
      return true;
    default:
      return false;
  }
}

/** Every array in `value` against the default limit, with no schema to follow. */
function walkUnguided(
  value: unknown,
  path: (string | number)[],
  limit: number,
  depth: number,
): CollectionBoundViolation | undefined {
  if (depth > MAX_DEPTH || value === null || typeof value !== 'object') return undefined;
  // A Buffer or typed array holds only numbers; walking it would visit every byte.
  if (ArrayBuffer.isView(value)) return undefined;
  if (Array.isArray(value)) {
    if (value.length > limit) return { path: path.slice(), maximum: limit, exact: false };
    for (let i = 0; i < value.length; i++) {
      const item = value[i];
      if (item !== null && typeof item === 'object') {
        path.push(i);
        const found = walkUnguided(item, path, limit, depth + 1);
        path.pop();
        if (found) return found;
      }
    }
    return undefined;
  }
  const obj = value as Record<string, unknown>;
  for (const key in obj) {
    if (!Object.hasOwn(obj, key)) continue;
    const child = obj[key];
    if (child !== null && typeof child === 'object') {
      path.push(key);
      const found = walkUnguided(child, path, limit, depth + 1);
      path.pop();
      if (found) return found;
    }
  }
  return undefined;
}

/**
 * The first array in `value` that is over its bound, following `schema` where it can and
 * falling back to the default limit where it cannot. Never throws and never allocates per
 * element.
 */
export function findCollectionBoundViolation(
  schema: unknown,
  value: unknown,
  limit: number = resolveInputArrayMaxItems(),
  path: (string | number)[] = [],
  depth = 0,
): CollectionBoundViolation | undefined {
  if (depth > MAX_DEPTH) return undefined;
  const def = defOf(schema);
  switch (def?.type) {
    case 'optional':
    case 'nullable':
    case 'default':
    case 'prefault':
    case 'nonoptional':
    case 'catch':
    case 'readonly':
      return findCollectionBoundViolation(def.innerType, value, limit, path, depth + 1);
    case 'pipe':
      return findCollectionBoundViolation(def.in, value, limit, path, depth + 1);
    case 'array': {
      if (!Array.isArray(value)) return undefined;
      const bound = arrayBound(def);
      if (bound) {
        if (value.length > bound.maximum) return { path: path.slice(), ...bound };
      } else if (value.length > limit) {
        return { path: path.slice(), maximum: limit, exact: false };
      }
      if (isScalarLeafSchema(def.element)) return undefined;
      for (let i = 0; i < value.length; i++) {
        path.push(i);
        const found = findCollectionBoundViolation(def.element, value[i], limit, path, depth + 1);
        path.pop();
        if (found) return found;
      }
      return undefined;
    }
    case 'object': {
      if (!isPlainObject(value)) return undefined;
      const shape = (def.shape ?? {}) as Record<string, unknown>;
      for (const key in value) {
        if (!Object.hasOwn(value, key)) continue;
        const propVal = value[key];
        if (propVal === null || typeof propVal !== 'object') continue;
        const child = Object.hasOwn(shape, key) ? shape[key] : def.catchall;
        path.push(key);
        const found =
          child === undefined || defOf(child)?.type === 'never'
            ? walkUnguided(propVal, path, limit, depth + 1)
            : findCollectionBoundViolation(child, propVal, limit, path, depth + 1);
        path.pop();
        if (found) return found;
      }
      return undefined;
    }
    case 'record': {
      if (!isPlainObject(value)) return undefined;
      if (isScalarLeafSchema(def.valueType)) return undefined;
      for (const key in value) {
        if (!Object.hasOwn(value, key)) continue;
        const propVal = value[key];
        if (propVal === null || typeof propVal !== 'object') continue;
        path.push(key);
        const found = findCollectionBoundViolation(def.valueType, propVal, limit, path, depth + 1);
        path.pop();
        if (found) return found;
      }
      return undefined;
    }
    case 'tuple': {
      if (!Array.isArray(value)) return undefined;
      const items = (def.items as unknown[]) ?? [];
      if (def.rest === null && value.length > items.length) {
        // zod reports a too_big here itself and walks nothing past the tuple: bounded.
        return undefined;
      }
      if (value.length > items.length + limit)
        return { path: path.slice(), maximum: items.length + limit, exact: false };
      for (let i = 0; i < value.length; i++) {
        const child = i < items.length ? items[i] : def.rest;
        path.push(i);
        const found = findCollectionBoundViolation(child, value[i], limit, path, depth + 1);
        path.pop();
        if (found) return found;
      }
      return undefined;
    }
    case 'intersection':
      return (
        findCollectionBoundViolation(def.left, value, limit, path, depth + 1) ??
        findCollectionBoundViolation(def.right, value, limit, path, depth + 1)
      );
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
      return undefined;
    default:
      // Unions, `any`, `unknown`, lazy schemas, sets, maps, custom: the schema cannot be followed
      // here, so every array inside gets the default limit.
      return walkUnguided(value, path, limit, depth);
  }
}

/** `schema.safeParse(value)`, refusing an over-long array first (see the module comment). */
export function safeParseBounded<S extends z.ZodType>(
  schema: S,
  value: unknown,
  limit?: number,
): z.ZodSafeParseResult<z.output<S>> {
  const violation = findCollectionBoundViolation(
    schema,
    value,
    limit ?? resolveInputArrayMaxItems(),
  );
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
