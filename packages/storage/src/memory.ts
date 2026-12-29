import { type CreateObjectStorageOptions, createObjectStorage } from './store.js';
import type { ObjectReference, ObjectStorage } from './types.js';

const CHUNK_BYTES = 64 * 1024;

/** In-memory storage for tests and local development. Follows the same rules as S3. */
export function createMemoryObjectStorage(options: CreateObjectStorageOptions = {}): ObjectStorage {
  const objects = new Map<string, { reference: ObjectReference; content: Uint8Array }>();
  return createObjectStorage(
    {
      async create(reference, received) {
        const source = received.open();
        const parts: Uint8Array[] = [];
        if (source instanceof Uint8Array) parts.push(source);
        else for await (const chunk of source) parts.push(chunk as Uint8Array);
        // No await between the check and the write, so one of two writers wins.
        if (objects.has(reference.key)) return false;
        objects.set(reference.key, { reference, content: Buffer.concat(parts) });
        return true;
      },
      async head(key) {
        const found = objects.get(key);
        return found ? { ...found.reference, checksumVerified: true } : null;
      },
      async open(key, signal) {
        const found = objects.get(key);
        if (!found) return null;
        return (async function* () {
          for (let at = 0; at < found.content.byteLength; at += CHUNK_BYTES) {
            signal?.throwIfAborted();
            yield Uint8Array.from(found.content.subarray(at, at + CHUNK_BYTES));
          }
        })();
      },
    },
    options,
  );
}
