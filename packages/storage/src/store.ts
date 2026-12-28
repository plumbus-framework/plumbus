import { checked, DEFAULT_MAX_BYTES, measure, type ReceivedContent, receive } from './content.js';
import {
  ObjectChecksumError,
  ObjectExistsError,
  ObjectNotFoundError,
  ObjectStorageError,
} from './errors.js';
import { assertObjectKey } from './key.js';
import type { ObjectReference, ObjectStorage, ObjectStorageLimits, PutOptions } from './types.js';

/** What a provider implements; the shared rules live in {@link createObjectStorage}. */
export interface ObjectStorageBackend {
  /** Store atomically, only if the key is free. `false` when it is taken. */
  create(
    reference: ObjectReference,
    content: ReceivedContent,
    signal: AbortSignal | undefined,
  ): Promise<boolean>;
  head(key: string): Promise<ObjectReference | null>;
  /** The raw content, or `null` when there is none. */
  open(key: string, signal: AbortSignal | undefined): Promise<AsyncIterable<Uint8Array> | null>;
}

export interface CreateObjectStorageOptions extends ObjectStorageLimits {
  /** Where uploads over 8 MiB are written while they are received. Default: the system's. */
  spoolDirectory?: string;
}

/** The storage rules around one backend: keys, limits, checksums and write-once. */
export function createObjectStorage(
  backend: ObjectStorageBackend,
  options: CreateObjectStorageOptions = {},
): ObjectStorage {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new ObjectStorageError('maxBytes must be a whole number of at least 1', { maxBytes });
  }

  async function open(key: string, signal: AbortSignal | undefined) {
    const source = await backend.open(key, signal);
    if (source === null) throw new ObjectNotFoundError(key);
    return source;
  }

  return {
    async put(key, body, putOptions: PutOptions = {}) {
      assertObjectKey(key);
      const content = await receive(key, body, putOptions, {
        maxBytes,
        spoolDirectory: options.spoolDirectory,
      });
      try {
        const reference: ObjectReference = {
          key,
          size: content.size,
          sha256: content.sha256,
          contentType: putOptions.contentType ?? 'application/octet-stream',
        };
        if (await backend.create(reference, content, putOptions.signal)) {
          return { ...reference, created: true };
        }
        // The same content again is a retry of this upload, not a conflict. The stored details
        // only say what was put there, so the bytes are read before that is confirmed.
        const existing = await backend.head(key);
        if (existing?.sha256 !== reference.sha256) throw new ObjectExistsError(key);
        const actual = await measure(await open(key, putOptions.signal));
        if (actual.sha256 !== reference.sha256) {
          throw new ObjectChecksumError(key, reference.sha256, actual.sha256);
        }
        return { ...existing, created: false };
      } finally {
        await content.dispose();
      }
    },

    async head(key) {
      assertObjectKey(key);
      return backend.head(key);
    },

    async *read(target, readOptions) {
      const key = typeof target === 'string' ? target : target.key;
      assertObjectKey(key);
      const expected = typeof target === 'string' ? await backend.head(key) : target;
      if (expected === null) throw new ObjectNotFoundError(key);
      yield* checked(key, await open(key, readOptions?.signal), expected);
    },

    async verify(reference, readOptions) {
      assertObjectKey(reference.key);
      const actual = await measure(await open(reference.key, readOptions?.signal));
      return {
        valid: actual.sha256 === reference.sha256 && actual.size === reference.size,
        actual,
      };
    },
  };
}
