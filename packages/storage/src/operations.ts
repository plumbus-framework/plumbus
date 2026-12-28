import { randomUUID } from 'node:crypto';
import { ObjectExistsError, ObjectStorageError } from './errors.js';
import type { ObjectReference, ObjectStorage, PutResult } from './types.js';

/**
 * Copy one file to another store, checking its content on the way: for restoring a backup, or
 * moving to a new bucket. The reference in your database stays valid in the new store.
 */
export function copyObject(
  reference: ObjectReference,
  from: ObjectStorage,
  to: ObjectStorage,
): Promise<PutResult> {
  return to.put(reference.key, from.read(reference), {
    contentType: reference.contentType,
    sha256: reference.sha256,
  });
}

/**
 * Throw unless `storage` really refuses to overwrite. Some S3-compatible services accept the
 * condition and ignore it. Writes one small file under `plumbus-write-once-check/`, which stays
 * there, because this package never deletes.
 */
export async function assertWriteOnce(storage: ObjectStorage): Promise<void> {
  const key = `plumbus-write-once-check/${randomUUID()}`;
  await storage.put(key, 'first');
  try {
    await storage.put(key, 'second');
  } catch (err) {
    if (err instanceof ObjectExistsError) return;
    throw err;
  }
  throw new ObjectStorageError(
    'This storage service overwrites existing files: it ignores If-None-Match on uploads',
  );
}
