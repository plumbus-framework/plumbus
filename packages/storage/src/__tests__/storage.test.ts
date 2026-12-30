import { createHash } from 'node:crypto';
import { getEventListeners } from 'node:events';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { receive, writeAll } from '../content.js';
import {
  assertWriteOnce,
  type CreateObjectStorageOptions,
  copyObject,
  createMemoryObjectStorage,
  createObjectStorage,
  InvalidObjectKeyError,
  ObjectChecksumError,
  ObjectExistsError,
  ObjectNotFoundError,
  type ObjectStorage,
  type ObjectStorageBackend,
  ObjectStorageError,
  ObjectTooLargeError,
  objectKey,
} from '../index.js';
import { createS3ObjectStorage } from '../s3.js';
import { type FakeS3, startFakeS3 } from './fake-s3.js';

let s3: FakeS3;
let spoolDirectory: string;
beforeAll(async () => {
  s3 = await startFakeS3();
});
afterAll(async () => {
  await s3.close();
});
beforeEach(() => {
  s3.objects.clear();
  s3.requests.length = 0;
  s3.failNext.length = 0;
  s3.ignoreConditions = false;
  spoolDirectory = mkdtempSync(join(tmpdir(), 'plumbus-storage-test-'));
});
afterEach(() => {
  // Whatever happened to the upload, its temporary file is gone.
  expect(readdirSync(spoolDirectory)).toEqual([]);
  rmSync(spoolDirectory, { recursive: true, force: true });
});

const openS3 = (options: CreateObjectStorageOptions & { bucket?: string; prefix?: string } = {}) =>
  createS3ObjectStorage({
    bucket: 'documents',
    prefix: 'app/',
    region: 'us-east-1',
    endpoint: s3.endpoint,
    forcePathStyle: true,
    credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
    spoolDirectory,
    ...options,
  });
const openMemory = (options: CreateObjectStorageOptions = {}) =>
  createMemoryObjectStorage({ spoolDirectory, ...options });

const sha256 = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
async function readAll(storage: ObjectStorage, target: Parameters<ObjectStorage['read']>[0]) {
  const parts: Uint8Array[] = [];
  for await (const part of storage.read(target)) parts.push(part);
  return Buffer.concat(parts);
}
async function* streamOf(...parts: string[]) {
  for (const part of parts) yield Buffer.from(part);
}
async function* megabytes(count: number) {
  for (let i = 0; i < count; i++) yield Buffer.alloc(1024 * 1024, i);
}

describe.each([
  ['memory', openMemory],
  ['S3', openS3],
])('%s storage', (_name, open) => {
  it('stores bytes unchanged and returns a reference with their SHA-256', async () => {
    const storage = open();
    const bytes = Uint8Array.from([0, 255, 10, 13, 128]);
    const { created, ...reference } = await storage.put('a/1', bytes, {
      contentType: 'application/pdf',
    });
    expect(created).toBe(true);
    expect(reference).toEqual({
      key: 'a/1',
      size: 5,
      sha256: sha256(bytes),
      contentType: 'application/pdf',
    });
    expect(await storage.head('a/1')).toEqual(reference);
    expect(await readAll(storage, reference)).toEqual(Buffer.from(bytes));
    expect(await storage.verify(reference)).toMatchObject({ valid: true });
  });

  it('takes a stream, an empty file, and one larger than the memory limit', async () => {
    const storage = open();
    expect(await storage.put('s', streamOf('ab', 'c'))).toMatchObject({
      size: 3,
      sha256: sha256('abc'),
    });
    expect(await storage.put('empty', '')).toMatchObject({ size: 0, sha256: sha256('') });
    expect(await readAll(storage, 'empty')).toHaveLength(0);
    const large = await storage.put('large', megabytes(10));
    expect(large.size).toBe(10 * 1024 * 1024);
    expect(await storage.verify(large)).toMatchObject({ valid: true });
  });

  it('accepts a plain iterable of chunks from untyped callers', async () => {
    const storage = createMemoryObjectStorage();
    const chunks = [Buffer.from('hel'), Buffer.from('lo')];
    const stored = await storage.put('plain-iterable', chunks as never);
    expect(stored.size).toBe(5);
  });

  it('never overwrites: other content is refused, the same content is a retry', async () => {
    const storage = open();
    const first = await storage.put('k', 'original');
    await expect(storage.put('k', 'other')).rejects.toBeInstanceOf(ObjectExistsError);
    expect(await storage.put('k', 'original')).toEqual({ ...first, created: false });
    expect((await readAll(storage, 'k')).toString()).toBe('original');
  });

  it('lets one of two simultaneous writers win', async () => {
    const storage = open();
    const results = await Promise.allSettled([
      storage.put('k', streamOf('one')),
      storage.put('k', streamOf('two')),
    ]);
    const winner = results.find((result) => result.status === 'fulfilled');
    const loser = results.find((result) => result.status === 'rejected');
    expect(loser?.reason).toBeInstanceOf(ObjectExistsError);
    expect((await storage.head('k'))?.sha256).toBe(winner?.value.sha256);
  });

  it('refuses a wrong checksum and stores nothing', async () => {
    const storage = open();
    await expect(storage.put('k', 'abc', { sha256: sha256('abd') })).rejects.toBeInstanceOf(
      ObjectChecksumError,
    );
    expect(await storage.head('k')).toBeNull();
    await storage.put('k', 'abc', { sha256: sha256('abc').toUpperCase() });
  });

  it('stores nothing when the upload is interrupted, and the key stays free', async () => {
    const storage = open();
    async function* broken() {
      yield* megabytes(9);
      throw new Error('connection reset');
    }
    await expect(storage.put('k', broken())).rejects.toThrow('connection reset');

    const controller = new AbortController();
    async function* stalled() {
      yield Buffer.from('a');
      controller.abort(new Error('cancelled'));
      await new Promise(() => {});
    }
    await expect(storage.put('k', stalled(), { signal: controller.signal })).rejects.toThrow(
      'cancelled',
    );
    expect(await storage.head('k')).toBeNull();
    expect(await storage.put('k', 'complete')).toMatchObject({ created: true });
  });

  it('refuses a file over the limit while it is still arriving', async () => {
    const storage = open({ maxBytes: 5 });
    let produced = 0;
    async function* endless() {
      for (;;) {
        produced += 1;
        yield Buffer.from('abc');
      }
    }
    await expect(storage.put('k', endless())).rejects.toBeInstanceOf(ObjectTooLargeError);
    expect(produced).toBe(2);
    expect(await storage.put('k', 'abcde')).toMatchObject({ size: 5 });
  });

  it('answers for a missing file', async () => {
    const storage = open();
    expect(await storage.head('none')).toBeNull();
    await expect(readAll(storage, 'none')).rejects.toBeInstanceOf(ObjectNotFoundError);
    await expect(
      storage.verify({ key: 'none', size: 1, sha256: sha256('a'), contentType: 'x' }),
    ).rejects.toBeInstanceOf(ObjectNotFoundError);
  });

  it('detects content that is not what the reference says', async () => {
    const storage = open();
    const { created: _created, ...reference } = await storage.put('k', 'abc');
    const wrong = { ...reference, sha256: sha256('other') };
    await expect(readAll(storage, wrong)).rejects.toBeInstanceOf(ObjectChecksumError);
    expect(await storage.verify(wrong)).toEqual({
      valid: false,
      actual: { size: 3, sha256: sha256('abc') },
    });
  });

  it('restores to a new location with the same reference', async () => {
    const backup = open();
    const { created: _created, ...reference } = await backup.put('t/doc', megabytes(9), {
      contentType: 'application/pdf',
    });
    const restored = createMemoryObjectStorage({ spoolDirectory });
    expect(await copyObject(reference, backup, restored)).toEqual({ ...reference, created: true });
    expect(await restored.verify(reference)).toMatchObject({ valid: true });
    const damaged = { ...reference, sha256: sha256('x') };
    const target = createMemoryObjectStorage({ spoolDirectory });
    await expect(copyObject(damaged, backup, target)).rejects.toBeInstanceOf(ObjectChecksumError);
    expect(await target.head('t/doc')).toBeNull();
  });

  it('refuses keys that could reach elsewhere', async () => {
    const storage = open();
    for (const key of ['', '/a', 'a/', 'a//b', '../a', 'a/./b', 'a b', 'é', 'x'.repeat(801)]) {
      await expect(storage.put(key, 'a')).rejects.toBeInstanceOf(InvalidObjectKeyError);
      await expect(storage.head(key)).rejects.toBeInstanceOf(InvalidObjectKeyError);
      await expect(readAll(storage, key)).rejects.toBeInstanceOf(InvalidObjectKeyError);
    }
  });

  it('passes the write-once check', async () => {
    await expect(assertWriteOnce(open())).resolves.toBeUndefined();
  });
});

describe('objectKey', () => {
  it('keeps every part a segment of its own', () => {
    expect(objectKey('tenant-1', '../../x', 'a b/ü.pdf')).toBe(
      'tenant-1/..%2F..%2Fx/a%20b%2F%C3%BC.pdf',
    );
    expect(objectKey('t', '..')).toBe('t/%2E%2E');
    expect(objectKey('t', "it's(1)*!~")).toBe('t/it%27s%281%29%2A%21%7E');
    expect(() => objectKey('t', '')).toThrow(InvalidObjectKeyError);
  });
});

describe('S3 specifics', () => {
  it('sends one conditional, checksummed PUT under the prefix, and no ACL', async () => {
    await openS3({}).put('k', 'abc');
    expect(s3.requests).toHaveLength(1);
    const [request] = s3.requests;
    expect(request?.path).toBe('documents/app/k');
    expect(request?.headers).toMatchObject({
      'if-none-match': '*',
      'x-amz-checksum-sha256': createHash('sha256').update('abc').digest('base64'),
    });
    expect(Object.keys(request?.headers ?? {}).filter((name) => /acl|grant/.test(name))).toEqual(
      [],
    );
  });

  it('detects bytes damaged after they were stored', async () => {
    const storage = openS3();
    const reference = await storage.put('k', 'abc');
    const stored = s3.objects.get('documents/app/k');
    if (stored) stored.body = Buffer.from('abX');
    await expect(readAll(storage, 'k')).rejects.toBeInstanceOf(ObjectChecksumError);
    expect(await storage.verify(reference)).toMatchObject({ valid: false });
  });

  it('retries while another upload of the key is in progress', async () => {
    s3.failNext.push(409, 409);
    expect(await openS3().put('k', 'abc')).toMatchObject({ created: true });
  });

  it.each([
    ['small', () => 'abc'],
    ['spooled', () => megabytes(9)],
  ] as const)('sends a %s file again after a passing error', async (_name, body) => {
    const storage = openS3();
    s3.failNext.push(503, 500);
    const stored = await storage.put('k', body());
    expect(stored.created).toBe(true);
    expect(await storage.verify(stored)).toMatchObject({ valid: true });
  });

  it('does not repeat a refusal, and stops waiting when cancelled', async () => {
    s3.failNext.push(403);
    await expect(openS3().put('k', 'abc')).rejects.toThrow();
    expect(s3.requests).toHaveLength(1);
    const controller = new AbortController();
    s3.failNext.push(409, 409, 409, 409, 409);
    setTimeout(() => controller.abort(new Error('cancelled')), 60);
    await expect(openS3().put('k', 'abc', { signal: controller.signal })).rejects.toThrow();
    expect(s3.requests.length).toBeLessThan(5);
  });

  it('does not confirm a retry when the stored bytes were damaged', async () => {
    const storage = openS3();
    await storage.put('k', 'abc');
    const stored = s3.objects.get('documents/app/k');
    if (stored) stored.body = Buffer.from('abX');
    await expect(storage.put('k', 'abc')).rejects.toBeInstanceOf(ObjectChecksumError);
  });

  it('finds a service that ignores the write-once condition', async () => {
    s3.ignoreConditions = true;
    await expect(assertWriteOnce(openS3())).rejects.toBeInstanceOf(ObjectStorageError);
  });

  it('refuses a limit S3 cannot store atomically', () => {
    expect(() => openS3({ maxBytes: 6 * 1024 ** 3 })).toThrow('5 GiB');
  });
});

describe('writeAll', () => {
  it('continues after a partial write, and fails when nothing more is written', async () => {
    const written: number[] = [];
    const file = (most: number) => ({
      write: async (bytes: Uint8Array, offset: number, length: number) => {
        const bytesWritten = Math.min(length, most);
        written.push(...bytes.subarray(offset, offset + bytesWritten));
        return { bytesWritten, buffer: bytes };
      },
    });
    await writeAll(file(2) as never, Uint8Array.from([1, 2, 3, 4, 5]));
    expect(written).toEqual([1, 2, 3, 4, 5]);
    await expect(writeAll(file(0) as never, Uint8Array.from([1]))).rejects.toThrow('to disk');
  });
});

describe('S3 verified-checksum conflict fast path', () => {
  const sha256Base64 = (value: string | Uint8Array) =>
    createHash('sha256').update(value).digest('base64');

  it.each([
    ['FULL_OBJECT', { 'x-amz-checksum-type': 'FULL_OBJECT' }],
    ['omitted ChecksumType (single-part)', {}],
  ] as const)('confirms an idempotent retry with 0 GetObject calls when S3 returns verified %s ChecksumSHA256', async (_label, extraHeaders) => {
    const storage = openS3();
    const first = await storage.put('k', 'hello world');
    const stored = s3.objects.get('documents/app/k');
    expect(stored).toBeDefined();
    if (stored) {
      stored.headers['x-amz-checksum-sha256'] = sha256Base64('hello world');
      Object.assign(stored.headers, extraHeaders);
    }

    s3.requests.length = 0;
    const retry = await storage.put('k', 'hello world');
    expect(retry).toEqual({ ...first, created: false });
    expect('checksumVerified' in retry).toBe(false);

    const headed = await storage.head('k');
    expect(headed).toEqual({
      key: first.key,
      size: first.size,
      sha256: first.sha256,
      contentType: first.contentType,
    });
    expect(headed !== null && 'checksumVerified' in headed).toBe(false);

    expect(s3.requests.filter((r) => r.method === 'GET')).toHaveLength(0);
    expect(s3.requests.filter((r) => r.method === 'HEAD')).toHaveLength(2);
  });

  it('rejects a mismatching verified ChecksumSHA256 with ObjectExistsError and 0 GetObject calls', async () => {
    const storage = openS3();
    await storage.put('k', 'original');
    const stored = s3.objects.get('documents/app/k');
    if (stored) {
      stored.headers['x-amz-checksum-sha256'] = sha256Base64('original');
      stored.headers['x-amz-checksum-type'] = 'FULL_OBJECT';
    }

    s3.requests.length = 0;
    await expect(storage.put('k', 'different')).rejects.toBeInstanceOf(ObjectExistsError);
    expect(s3.requests.filter((r) => r.method === 'GET')).toHaveLength(0);
    expect(s3.requests.filter((r) => r.method === 'HEAD')).toHaveLength(1);
  });

  it('falls back to GetObject when S3 ChecksumType is COMPOSITE', async () => {
    const storage = openS3();
    const first = await storage.put('k', 'abc');
    const stored = s3.objects.get('documents/app/k');
    if (stored) {
      stored.headers['x-amz-checksum-sha256'] = sha256Base64('abc');
      stored.headers['x-amz-checksum-type'] = 'COMPOSITE';
    }

    s3.requests.length = 0;
    expect(await storage.put('k', 'abc')).toEqual({ ...first, created: false });
    expect(s3.requests.filter((r) => r.method === 'GET')).toHaveLength(1);

    // If bytes were damaged behind a COMPOSITE checksum + mutable metadata, read-back catches it.
    if (stored) stored.body = Buffer.from('abX');
    s3.requests.length = 0;
    await expect(storage.put('k', 'abc')).rejects.toBeInstanceOf(ObjectChecksumError);
    expect(s3.requests.filter((r) => r.method === 'GET')).toHaveLength(1);
  });

  it('falls back to GetObject when ChecksumSHA256 has a composite part suffix or only mutable metadata exists', async () => {
    const storage = openS3();
    const first = await storage.put('k', 'abc');
    const stored = s3.objects.get('documents/app/k');

    // Only mutable metadata (no x-amz-checksum-sha256):
    s3.requests.length = 0;
    expect(await storage.put('k', 'abc')).toEqual({ ...first, created: false });
    expect(s3.requests.filter((r) => r.method === 'GET')).toHaveLength(1);

    // Malformed / multipart composite suffix without ChecksumType header:
    if (stored) stored.headers['x-amz-checksum-sha256'] = `${sha256Base64('abc')}-2`;
    s3.requests.length = 0;
    expect(await storage.put('k', 'abc')).toEqual({ ...first, created: false });
    expect(s3.requests.filter((r) => r.method === 'GET')).toHaveLength(1);
  });

  it('rejects verified conflict when size differs without opening, and falls back when verified fields are invalid', async () => {
    const digest = sha256('abc');
    let openCalls = 0;

    // 1. Verified digest matches, verified size mismatches => ObjectExistsError, 0 open() calls.
    const mismatchBackend: ObjectStorageBackend = {
      async create() {
        return false;
      },
      async head(key) {
        return {
          key,
          size: 99,
          sha256: digest,
          contentType: 'application/octet-stream',
          checksumVerified: true,
        };
      },
      async open() {
        openCalls += 1;
        return null;
      },
    };
    const mismatchStore = createObjectStorage(mismatchBackend, { spoolDirectory });
    await expect(mismatchStore.put('k', 'abc')).rejects.toBeInstanceOf(ObjectExistsError);
    expect(openCalls).toBe(0);

    // 2. Backend claims checksumVerified: true but returns invalid size (-1) => MUST call open().
    const invalidSizeBackend: ObjectStorageBackend = {
      async create() {
        return false;
      },
      async head(key) {
        return {
          key,
          size: -1,
          sha256: digest,
          contentType: 'application/octet-stream',
          checksumVerified: true,
        };
      },
      async open() {
        openCalls += 1;
        return streamOf('abc');
      },
    };
    const invalidSizeStore = createObjectStorage(invalidSizeBackend, { spoolDirectory });
    const invalidSizeRetry = await invalidSizeStore.put('k', 'abc');
    expect(invalidSizeRetry).toEqual({
      key: 'k',
      size: 3,
      sha256: digest,
      contentType: 'application/octet-stream',
      created: false,
    });
    expect(await invalidSizeStore.verify(invalidSizeRetry)).toEqual({
      valid: true,
      actual: { size: 3, sha256: digest },
    });
    expect(openCalls).toBe(2);

    // 3. Backend without checksumVerified flag => MUST call open().
    let unverifiedOpenCalls = 0;
    const customBackend: ObjectStorageBackend = {
      async create() {
        return false;
      },
      async head(key) {
        return {
          key,
          size: 3,
          sha256: digest,
          contentType: 'application/octet-stream',
        };
      },
      async open() {
        unverifiedOpenCalls += 1;
        return streamOf('abc');
      },
    };
    const customStore = createObjectStorage(customBackend, { spoolDirectory });
    expect(await customStore.put('k', 'abc')).toMatchObject({ created: false });
    expect(unverifiedOpenCalls).toBe(1);
  });
});

describe('receive() in-memory fast path and AbortSignal hygiene', () => {
  it('keeps >8 MiB Uint8Array and string payloads in memory with 0 temp files and protects against mutation', async () => {
    const nineMiB = 9 * 1024 * 1024;
    const backing = new Uint8Array(nineMiB + 16);
    backing.fill(0x5a);
    const slice = backing.subarray(8, 8 + nineMiB);
    const expectedHash = sha256(slice);

    const recBuf = await receive('k-u8', slice, undefined, {
      maxBytes: 20 * 1024 * 1024,
      spoolDirectory,
    });
    try {
      // Zero temp files written even BEFORE dispose():
      expect(readdirSync(spoolDirectory)).toEqual([]);
      expect(recBuf.size).toBe(nineMiB);
      expect(recBuf.sha256).toBe(expectedHash);

      // Mutating caller buffer must not affect the received payload:
      slice[0] = 0x00;
      const opened1 = recBuf.open();
      const opened2 = recBuf.open();
      expect(opened1).toBeInstanceOf(Uint8Array);
      expect(opened2).toBeInstanceOf(Uint8Array);
      expect((opened1 as Uint8Array)[0]).toBe(0x5a);
      expect(sha256(opened1 as Uint8Array)).toBe(expectedHash);
      expect((opened2 as Uint8Array).byteLength).toBe(nineMiB);
    } finally {
      await recBuf.dispose();
    }

    const largeStr = 'x'.repeat(nineMiB);
    const recStr = await receive('k-str', largeStr, undefined, {
      maxBytes: 20 * 1024 * 1024,
      spoolDirectory,
    });
    try {
      expect(readdirSync(spoolDirectory)).toEqual([]);
      expect(recStr.size).toBe(nineMiB);
      expect(recStr.sha256).toBe(sha256(largeStr));
      const opened = recStr.open();
      expect(opened).toBeInstanceOf(Uint8Array);
      expect((opened as Uint8Array).byteLength).toBe(nineMiB);
    } finally {
      await recStr.dispose();
    }
  });

  it('enforces maxBytes (using UTF-8 byte length) and sha256 on in-memory payloads without spooling', async () => {
    // 'é' is 2 UTF-8 bytes: length 3 chars = 6 bytes > maxBytes 5.
    await expect(
      receive('k', 'ééé', undefined, { maxBytes: 5, spoolDirectory }),
    ).rejects.toBeInstanceOf(ObjectTooLargeError);

    await expect(
      receive('k', new Uint8Array(9 * 1024 * 1024), undefined, {
        maxBytes: 8 * 1024 * 1024,
        spoolDirectory,
      }),
    ).rejects.toBeInstanceOf(ObjectTooLargeError);

    await expect(
      receive(
        'k',
        new Uint8Array(9 * 1024 * 1024),
        { sha256: sha256('wrong') },
        {
          maxBytes: 20 * 1024 * 1024,
          spoolDirectory,
        },
      ),
    ).rejects.toBeInstanceOf(ObjectChecksumError);

    expect(readdirSync(spoolDirectory)).toEqual([]);
  });

  it('still spools streaming AsyncIterable inputs above 8 MiB to spoolDirectory and cleans up on dispose', async () => {
    const rec = await receive('k-stream', megabytes(9), undefined, {
      maxBytes: 20 * 1024 * 1024,
      spoolDirectory,
    });
    try {
      expect(readdirSync(spoolDirectory)).toHaveLength(1);
      expect(rec.size).toBe(9 * 1024 * 1024);
      const opened = rec.open();
      expect(opened).not.toBeInstanceOf(Uint8Array);
      if (!(opened instanceof Uint8Array)) opened.destroy();
    } finally {
      await rec.dispose();
    }
    expect(readdirSync(spoolDirectory)).toEqual([]);
  });

  it('handles AbortSignal before and during receive() with 0 leaked listeners', async () => {
    // 1. Pre-aborted signal on Uint8Array, string, and stream:
    const preAborted = new AbortController();
    preAborted.abort(new Error('already cancelled'));
    for (const body of ['abc', new Uint8Array([1, 2, 3]), streamOf('a', 'b')]) {
      await expect(
        receive('k', body, { signal: preAborted.signal }, { maxBytes: 1024, spoolDirectory }),
      ).rejects.toThrow('already cancelled');
      expect(getEventListeners(preAborted.signal, 'abort')).toHaveLength(0);
    }

    // 2. Normal completion on 4,096 small chunks with AbortSignal leaves 0 listeners:
    const okController = new AbortController();
    async function* manySmallChunks() {
      for (let i = 0; i < 4096; i++) yield Buffer.from([i & 0xff]);
    }
    const rec = await receive(
      'k',
      manySmallChunks(),
      { signal: okController.signal },
      { maxBytes: 1024 * 1024, spoolDirectory },
    );
    await rec.dispose();
    expect(rec.size).toBe(4096);
    expect(getEventListeners(okController.signal, 'abort')).toHaveLength(0);

    // 3. Async abort while stream is waiting on next chunk leaves 0 listeners:
    const midController = new AbortController();
    async function* slowStream() {
      yield Buffer.from('part1');
      await new Promise(() => {});
    }
    setTimeout(() => midController.abort(new Error('aborted mid-stream')), 15);
    await expect(
      receive(
        'k',
        slowStream(),
        { signal: midController.signal },
        { maxBytes: 1024, spoolDirectory },
      ),
    ).rejects.toThrow('aborted mid-stream');
    expect(getEventListeners(midController.signal, 'abort')).toHaveLength(0);

    // 4. Error mid-stream (ObjectTooLargeError) with attached AbortSignal leaves 0 listeners:
    const errController = new AbortController();
    await expect(
      receive(
        'k',
        streamOf('1234', '5678'),
        { signal: errController.signal },
        { maxBytes: 5, spoolDirectory },
      ),
    ).rejects.toBeInstanceOf(ObjectTooLargeError);
    expect(getEventListeners(errController.signal, 'abort')).toHaveLength(0);
  });

  it('destroys a pre-aborted Node Readable stream and preserves original errors when iterator.return throws synchronously', async () => {
    const { Readable } = await import('node:stream');
    const preAborted = new AbortController();
    preAborted.abort(new Error('pre-aborted'));
    const readable = Readable.from([Buffer.from('hello')]);

    await expect(
      receive('k-pre', readable, { signal: preAborted.signal }, { maxBytes: 1024, spoolDirectory }),
    ).rejects.toThrow('pre-aborted');
    await new Promise((resolve) => setImmediate(resolve));
    expect(readable.destroyed).toBe(true);
    expect(getEventListeners(preAborted.signal, 'abort')).toHaveLength(0);

    // Stalled Node Readable (never pushes data) must also be destroyed on pre-abort and mid-stream abort:
    const stalledPre = new Readable({ read() {} });
    await expect(
      receive(
        'k-stalled-pre',
        stalledPre,
        { signal: preAborted.signal },
        { maxBytes: 1024, spoolDirectory },
      ),
    ).rejects.toThrow('pre-aborted');
    expect(stalledPre.destroyed).toBe(true);

    const stalledMidController = new AbortController();
    const stalledMid = new Readable({ read() {} });
    setTimeout(() => stalledMidController.abort(new Error('stalled-mid-abort')), 10);
    await expect(
      receive(
        'k-stalled-mid',
        stalledMid,
        { signal: stalledMidController.signal },
        { maxBytes: 1024, spoolDirectory },
      ),
    ).rejects.toThrow('stalled-mid-abort');
    expect(stalledMid.destroyed).toBe(true);
    expect(getEventListeners(stalledMidController.signal, 'abort')).toHaveLength(0);

    // Synchronously throwing iterator.return() must not mask ObjectTooLargeError or abort:
    const throwingReturnSource: AsyncIterable<Uint8Array> = {
      [Symbol.asyncIterator]() {
        return {
          async next() {
            return { value: Buffer.from('123456'), done: false };
          },
          return() {
            throw new Error('return cleanup exploded');
          },
        };
      },
    };
    await expect(
      receive('k-too-big', throwingReturnSource, undefined, { maxBytes: 4, spoolDirectory }),
    ).rejects.toBeInstanceOf(ObjectTooLargeError);

    const abortController = new AbortController();
    const throwingReturnAbortSource: AsyncIterable<Uint8Array> = {
      [Symbol.asyncIterator]() {
        return {
          next() {
            return new Promise<IteratorResult<Uint8Array>>(() => {});
          },
          return() {
            throw new Error('return cleanup exploded');
          },
        };
      },
    };
    setTimeout(() => abortController.abort(new Error('cancelled-source')), 10);
    await expect(
      receive(
        'k-abort-throw',
        throwingReturnAbortSource,
        { signal: abortController.signal },
        { maxBytes: 1024, spoolDirectory },
      ),
    ).rejects.toThrow('cancelled-source');
  });

  it('rejects immediate cancellation after put() for in-memory strings and Uint8Arrays without storing', async () => {
    const store = createMemoryObjectStorage({ spoolDirectory });
    for (const [key, body] of [
      ['cancel-str', 'hello world'],
      ['cancel-u8', new Uint8Array([1, 2, 3, 4])],
    ] as const) {
      const controller = new AbortController();
      const pending = store.put(key, body, { signal: controller.signal });
      controller.abort(new Error('immediate cancel'));
      await expect(pending).rejects.toThrow('immediate cancel');
      expect(await store.head(key)).toBeNull();
    }
  });
});
