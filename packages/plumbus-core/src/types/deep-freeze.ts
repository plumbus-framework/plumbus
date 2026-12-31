/**
 * Recursively freeze an object graph (arrays and plain objects).
 * Skips functions and Zod schemas so runtime validation still works.
 */
export function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object' || ('_def' in value && 'safeParse' in value)) {
    return value;
  }

  if (Object.isFrozen(value)) {
    return value;
  }

  Object.freeze(value);

  if (Array.isArray(value)) {
    for (const item of value) {
      deepFreeze(item);
    }
    return value;
  }

  for (const key of Object.keys(value)) {
    deepFreeze((value as Record<string, unknown>)[key]);
  }

  return value;
}
