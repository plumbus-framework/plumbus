// ── @plumbus/storage ──
// Private, write-once files with SHA-256 references. The S3 provider is in
// `@plumbus/storage/s3`, so importing this entry does not load the AWS SDK.

export {
  InvalidObjectKeyError,
  ObjectChecksumError,
  ObjectExistsError,
  ObjectNotFoundError,
  ObjectStorageError,
  ObjectTooLargeError,
} from './errors.js';
export { assertObjectKey, objectKey } from './key.js';
export { createMemoryObjectStorage } from './memory.js';
export { assertWriteOnce, copyObject } from './operations.js';
export {
  type BackendObjectHead,
  createObjectStorage,
  type CreateObjectStorageOptions,
  type ObjectStorageBackend,
} from './store.js';
export type { ReceivedContent } from './content.js';
export type {
  ObjectBody,
  ObjectReference,
  ObjectStorage,
  ObjectStorageLimits,
  PutOptions,
  PutResult,
  ReadOptions,
  VerifyResult,
} from './types.js';
