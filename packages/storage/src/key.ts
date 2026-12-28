import { InvalidObjectKeyError } from './errors.js';

/** S3 allows 1024 bytes; the rest is left for the store's prefix. */
const MAX_KEY_BYTES = 800;
const KEY_CHARACTERS = /^[A-Za-z0-9._%=@+/-]+$/;

export function assertObjectKey(key: string): void {
  if (typeof key !== 'string' || !KEY_CHARACTERS.test(key)) {
    throw new InvalidObjectKeyError(
      String(key),
      'use letters, digits and ._%=@+-/ (objectKey() encodes anything else)',
    );
  }
  if (Buffer.byteLength(key, 'utf8') > MAX_KEY_BYTES) {
    throw new InvalidObjectKeyError(key, `longer than ${MAX_KEY_BYTES} bytes`);
  }
  if (key.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new InvalidObjectKeyError(key, 'empty, "." and ".." segments are not allowed');
  }
}

/**
 * Build a key from parts, encoding each so that no part can reach into another: a tenant or
 * file name containing `/` or `..` stays one segment. Start with the tenant id for tenant data.
 */
export function objectKey(...parts: string[]): string {
  const key = parts
    .map((part) =>
      encodeURIComponent(part)
        .replace(/[!'()*~]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
        .replace(/^\.+$/, (dots) => '%2E'.repeat(dots.length)),
    )
    .join('/');
  assertObjectKey(key);
  return key;
}
