import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { type FileHandle, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { ObjectChecksumError, ObjectStorageError, ObjectTooLargeError } from './errors.js';
import type { ObjectBody, PutOptions } from './types.js';

export const DEFAULT_MAX_BYTES = 100 * 1024 * 1024;
/** Uploads up to this size stay in memory; larger ones are spooled to a file. */
const MEMORY_LIMIT = 8 * 1024 * 1024;

/** A fully received upload: its size and checksum are known before anything is stored. */
export interface ReceivedContent {
  size: number;
  sha256: string;
  /** The content; a file stream when it was spooled. */
  open(): Uint8Array | Readable;
  /** Remove the spool file, if any. */
  dispose(): Promise<void>;
}

async function* chunksOf(body: ObjectBody): AsyncIterable<Uint8Array> {
  if (typeof body === 'string') yield Buffer.from(body, 'utf8');
  else if (body instanceof Uint8Array) yield body;
  else yield* body;
}

/** One `write` may store only part of the bytes. */
export async function writeAll(file: Pick<FileHandle, 'write'>, bytes: Uint8Array): Promise<void> {
  for (let done = 0; done < bytes.byteLength; ) {
    const { bytesWritten } = await file.write(bytes, done, bytes.byteLength - done);
    if (bytesWritten === 0) throw new ObjectStorageError('Could not write the upload to disk');
    done += bytesWritten;
  }
}

/** The value of `promise`, unless `signal` aborts first. */
export function abortable<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/**
 * Read the whole body, enforcing the size limit and the expected checksum, so that a source
 * that fails halfway, is too large or is wrong never reaches the store.
 */
export async function receive(
  key: string,
  body: ObjectBody,
  options: PutOptions | undefined,
  limits: { maxBytes: number; spoolDirectory?: string },
): Promise<ReceivedContent> {
  const hash = createHash('sha256');
  const buffered: Uint8Array[] = [];
  let size = 0;
  let file: FileHandle | undefined;
  let filePath: string | undefined;
  const dispose = async (): Promise<void> => {
    await file?.close().catch(() => undefined);
    file = undefined;
    if (filePath !== undefined) await rm(filePath, { force: true });
  };

  const iterator = chunksOf(body)[Symbol.asyncIterator]();
  try {
    for (;;) {
      const next = await abortable(Promise.resolve(iterator.next()), options?.signal);
      if (next.done) break;
      const chunk = next.value;
      size += chunk.byteLength;
      if (size > limits.maxBytes) throw new ObjectTooLargeError(key, limits.maxBytes);
      hash.update(chunk);
      if (file === undefined && size > MEMORY_LIMIT) {
        filePath = join(limits.spoolDirectory ?? tmpdir(), `plumbus-storage-${randomUUID()}`);
        file = await open(filePath, 'wx', 0o600);
        for (const part of buffered.splice(0)) await writeAll(file, part);
      }
      if (file) await writeAll(file, chunk);
      // Copied: the source may reuse its buffer for the next chunk.
      else buffered.push(Uint8Array.from(chunk));
    }
    await file?.close();
    file = undefined;
    const sha256 = hash.digest('hex');
    if (options?.sha256 !== undefined && options.sha256.toLowerCase() !== sha256) {
      throw new ObjectChecksumError(key, options.sha256.toLowerCase(), sha256);
    }
    const spooled = filePath;
    return {
      size,
      sha256,
      open: () => (spooled !== undefined ? createReadStream(spooled) : Buffer.concat(buffered)),
      dispose,
    };
  } catch (err) {
    await dispose();
    // Let the source release what it holds; its own failure is not interesting any more.
    void Promise.resolve(iterator.return?.()).catch(() => undefined);
    throw err;
  }
}

/** Pass `source` through and throw at its end when it is not the expected content. */
export async function* checked(
  key: string,
  source: AsyncIterable<Uint8Array>,
  expected: { size: number; sha256: string },
): AsyncIterable<Uint8Array> {
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of source) {
    hash.update(chunk);
    size += chunk.byteLength;
    yield chunk;
  }
  const actual = hash.digest('hex');
  if (actual !== expected.sha256 || size !== expected.size) {
    throw new ObjectChecksumError(key, expected.sha256, actual);
  }
}

export async function measure(
  source: AsyncIterable<Uint8Array>,
): Promise<{ size: number; sha256: string }> {
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of source) {
    hash.update(chunk);
    size += chunk.byteLength;
  }
  return { size, sha256: hash.digest('hex') };
}
