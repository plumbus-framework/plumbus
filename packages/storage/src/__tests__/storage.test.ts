import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  assertWriteOnce,
  type CreateObjectStorageOptions,
  copyObject,
  createMemoryObjectStorage,
  InvalidObjectKeyError,
  ObjectChecksumError,
  ObjectExistsError,
  ObjectNotFoundError,
  type ObjectStorage,
  ObjectStorageError,
  ObjectTooLargeError,
  objectKey,
} from '../index.js';
import { writeAll } from '../content.js';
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
