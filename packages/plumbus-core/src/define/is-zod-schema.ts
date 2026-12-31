import type { z } from 'zod';

/** Duck-type check for Zod schemas (works across different Zod instances) */
export function isZodSchema(value: unknown): value is z.ZodTypeAny {
  return (
    typeof value === 'object' &&
    value !== null &&
    '_def' in value &&
    'safeParse' in value &&
    typeof value.safeParse === 'function'
  );
}
