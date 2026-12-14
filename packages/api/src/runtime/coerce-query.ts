import { zodInnerType, zodObjectShape, zodTypeName } from '@plumbus/core';
import type { z } from 'zod';

type CoercibleKind = 'number' | 'boolean';

const queryCoercionCache = new WeakMap<object, ReadonlyMap<string, CoercibleKind>>();

/** Unwrap ZodOptional / ZodDefault / ZodNullable to find the inner coercible kind. */
function getExpectedType(field: unknown): CoercibleKind | undefined {
  if (!field) return undefined;
  const typeName = zodTypeName(field);
  if (typeName === 'ZodNumber') return 'number';
  if (typeName === 'ZodBoolean') return 'boolean';
  if (typeName === 'ZodOptional' || typeName === 'ZodDefault' || typeName === 'ZodNullable') {
    return getExpectedType(zodInnerType(field));
  }
  return undefined;
}

/** Extract and cache coercible query fields once per Zod schema instance. */
function getCoercibleFields(schema: z.ZodTypeAny): ReadonlyMap<string, CoercibleKind> {
  const cached = queryCoercionCache.get(schema);
  if (cached) return cached;
  const fields = new Map<string, CoercibleKind>();
  const shape = zodObjectShape(schema);
  if (shape) {
    for (const key in shape) {
      if (!Object.hasOwn(shape, key)) continue;
      const expected = getExpectedType(shape[key]);
      if (expected) fields.set(key, expected);
    }
  }
  queryCoercionCache.set(schema, fields);
  return fields;
}

/**
 * Coerce query-string values (always strings) to the types expected by the Zod schema.
 * Mirrors core route-generator behavior for partner GET routes.
 */
export function coerceQueryParams(query: unknown, schema: z.ZodTypeAny): Record<string, unknown> {
  const raw = (query ?? {}) as Record<string, unknown>;
  const fields = getCoercibleFields(schema);
  if (fields.size === 0) return raw;

  const result: Record<string, unknown> = {};
  for (const key in raw) {
    if (!Object.hasOwn(raw, key)) continue;
    const value = raw[key];
    if (typeof value !== 'string') {
      result[key] = value;
      continue;
    }
    const expectedType = fields.get(key);
    if (expectedType === 'number') {
      const n = Number(value);
      result[key] = Number.isNaN(n) ? value : n;
    } else if (expectedType === 'boolean') {
      result[key] = value === 'true' ? true : value === 'false' ? false : value;
    } else {
      result[key] = value;
    }
  }
  return result;
}
