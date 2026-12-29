import { z } from 'zod';

const placeholders = z
  .string()
  .trim()
  .pipe(z.enum(['development-secret', 'development-secret-placeholder-32chars-min']));

export function isJwtSecretPlaceholder(secret: unknown): boolean {
  return placeholders.safeParse(secret).success;
}

const secretSchema = z
  .string()
  .trim()
  .min(32)
  .refine((value) => !isJwtSecretPlaceholder(value));

/** Reject known shared defaults and short/padded HMAC keys in every environment. */
export function isValidJwtSecret(secret: unknown): secret is string {
  return secretSchema.safeParse(secret).success;
}
