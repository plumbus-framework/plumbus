/**
 * What identifies a stored file: keep it in your database. `sha256` proves later that the
 * content is still the original.
 */
export interface ObjectReference {
  key: string;
  /** Size in bytes. */
  size: number;
  /** SHA-256 of the content, 64 lowercase hex characters. */
  sha256: string;
  contentType: string;
}

export interface PutResult extends ObjectReference {
  /** `false` when the key already held exactly this content, for example after a retry. */
  created: boolean;
}

export type ObjectBody = Uint8Array | string | AsyncIterable<Uint8Array>;

export interface PutOptions {
  /** Default `application/octet-stream`. */
  contentType?: string;
  /** Expected SHA-256 (hex). Different content is refused, and nothing is stored. */
  sha256?: string;
  signal?: AbortSignal;
}

export interface ReadOptions {
  signal?: AbortSignal;
}

export interface VerifyResult {
  valid: boolean;
  /** What is stored now. */
  actual: { size: number; sha256: string };
}

/**
 * Private, write-once file storage. A key is written once and never overwritten; nothing here
 * creates a public URL. Content is addressed by a key you choose and checked by SHA-256.
 */
export interface ObjectStorage {
  /**
   * Store `body` under `key`. Resolves only when all of it is stored; a failed or interrupted
   * upload stores nothing. Throws `ObjectExistsError` when the key holds other content.
   */
  put(key: string, body: ObjectBody, options?: PutOptions): Promise<PutResult>;
  /** Details of a stored file, or `null`. */
  head(key: string): Promise<ObjectReference | null>;
  /**
   * Stream the content. After the last byte it is compared with the SHA-256 of `target` (a
   * reference) or of the stored details (a key); a difference throws
   * `ObjectChecksumError`, so do not act on the content before the stream has ended.
   */
  read(target: string | ObjectReference, options?: ReadOptions): AsyncIterable<Uint8Array>;
  /** Read the whole file and compare size and SHA-256 with the reference. */
  verify(reference: ObjectReference, options?: ReadOptions): Promise<VerifyResult>;
}

export interface ObjectStorageLimits {
  /** Largest file accepted, in bytes. Default 100 MiB. */
  maxBytes?: number;
}
