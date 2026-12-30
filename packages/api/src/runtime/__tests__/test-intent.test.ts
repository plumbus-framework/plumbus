import type { BigIntStats } from 'node:fs';
import { mkdir, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineCapability } from '@plumbus/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

const fsMock = vi.hoisted(() => ({
  actualReadFile: undefined as unknown as typeof import('node:fs/promises').readFile,
  actualStat: undefined as unknown as typeof import('node:fs/promises').stat,
  readFile: vi.fn(),
  stat: vi.fn(),
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  fsMock.actualReadFile = actual.readFile;
  fsMock.actualStat = actual.stat;
  fsMock.readFile.mockImplementation(actual.readFile);
  fsMock.stat.mockImplementation(actual.stat);
  return {
    ...actual,
    readFile: fsMock.readFile,
    stat: fsMock.stat,
  };
});

import { FixtureReadError, FixtureSchemaMismatchError, runSafeReply } from '../test-intent.js';

function makeCap(output: z.ZodTypeAny, fixture = 'fixtures/reply.json', name = 'getItem') {
  return defineCapability({
    name,
    kind: 'query',
    domain: 'demo',
    input: z.object({ id: z.string() }),
    output,
    effects: { data: [], events: [], external: [], ai: false },
    exposeAs: ['api'],
    api: {
      operationId: name,
      method: 'GET',
      path: `/items/{id}`,
      test: {
        enabled: true,
        modes: ['safe-reply'],
        safeReply: { fixture },
      },
    },
    handler: async () => ({ id: 'live', status: 'live' }),
  });
}

/** Wait past the 10 ms racy-mtime window so both mtimeNs and ctimeNs are settled on disk. */
async function waitPastRacyWindow(ms = 20): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

class Money {
  constructor(
    readonly amount: number,
    readonly currency: string,
  ) {}

  toJSON(): string {
    return `${this.amount} ${this.currency}`;
  }
}

describe('runSafeReply caching and invalidation', () => {
  let tmpDir = '';

  afterEach(async () => {
    vi.restoreAllMocks();
    fsMock.readFile.mockReset();
    fsMock.readFile.mockImplementation(fsMock.actualReadFile);
    fsMock.stat.mockReset();
    fsMock.stat.mockImplementation(fsMock.actualStat);
    if (tmpDir) {
      await rm(tmpDir, { recursive: true, force: true });
      tmpDir = '';
    }
  });

  async function createTmpDir(): Promise<string> {
    tmpDir = join(
      tmpdir(),
      `plumbus-test-intent-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    await mkdir(join(tmpDir, 'fixtures'), { recursive: true });
    return tmpDir;
  }

  it('immediately reflects fixture edits on disk (both immediate same-tick and after cache warm)', async () => {
    const root = await createTmpDir();
    const fixtureFile = join(root, 'fixtures/reply.json');
    const cap = makeCap(z.object({ id: z.string(), status: z.string() }));

    // Same-tick overwrite with identical byte length
    await writeFile(fixtureFile, JSON.stringify({ id: '1', status: 'v1' }));
    const first = await runSafeReply(cap, root);
    expect(first.data).toEqual({ id: '1', status: 'v1' });

    await writeFile(fixtureFile, JSON.stringify({ id: '1', status: 'v2' }));
    const second = await runSafeReply(cap, root);
    expect(second.data).toEqual({ id: '1', status: 'v2' });

    // Once past the racy window, first read populates cache and second read hits cache without disk I/O
    await waitPastRacyWindow();
    const cachedHit1 = await runSafeReply(cap, root);
    // Cleared only here: on a slow machine the read before the wait may already be cached.
    fsMock.readFile.mockClear();
    const cachedHit2 = await runSafeReply(cap, root);
    expect(cachedHit1.data).toEqual({ id: '1', status: 'v2' });
    expect(cachedHit2.data).toEqual({ id: '1', status: 'v2' });
    expect(fsMock.readFile).not.toHaveBeenCalled();

    await writeFile(fixtureFile, JSON.stringify({ id: '1', status: 'v3-updated' }));
    const afterEdit = await runSafeReply(cap, root);
    expect(afterEdit.data).toEqual({ id: '1', status: 'v3-updated' });
    expect(fsMock.readFile).toHaveBeenCalledTimes(1);
  });

  it('does not cache a file modified within the racy window so a delayed read after >10ms observes the overwrite', async () => {
    const root = await createTmpDir();
    const fixtureFile = join(root, 'fixtures/racy.json');
    const cap = makeCap(z.object({ id: z.string(), status: z.string() }), 'fixtures/racy.json');

    await writeFile(fixtureFile, JSON.stringify({ id: '1', status: 'v1' }));
    const frozenStat = (await fsMock.actualStat(fixtureFile, { bigint: true })) as BigIntStats;
    const latestStatMs = Number(
      (frozenStat.mtimeNs > frozenStat.ctimeNs ? frozenStat.mtimeNs : frozenStat.ctimeNs) /
        1_000_000n,
    );

    // Deterministically simulate two writes sharing identical coarse-tick stat metadata
    fsMock.stat.mockImplementation(async (targetPath, options) => {
      if (targetPath === fixtureFile) {
        return frozenStat;
      }
      return fsMock.actualStat(targetPath, options);
    });

    // Call 1 inside the 10ms racy window (age = 2ms): reads v1, MUST NOT cache it
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(latestStatMs + 2);
    fsMock.readFile.mockClear();
    const first = await runSafeReply(cap, root);
    expect(first.data).toEqual({ id: '1', status: 'v1' });
    expect(fsMock.readFile).toHaveBeenCalledTimes(1);

    // Same-tick overwrite with identical byte length (stat metadata still equals frozenStat)
    await writeFile(fixtureFile, JSON.stringify({ id: '1', status: 'v2' }));

    // Call 2 after >10ms (age = 50ms): must miss cache, observe v2 from disk, and now cache v2
    nowSpy.mockReturnValue(latestStatMs + 50);
    const second = await runSafeReply(cap, root);
    expect(second.data).toEqual({ id: '1', status: 'v2' });
    expect(fsMock.readFile).toHaveBeenCalledTimes(2);

    // Call 3 after settling (age = 55ms): hits cache with v2 without re-reading disk
    nowSpy.mockReturnValue(latestStatMs + 55);
    const third = await runSafeReply(cap, root);
    expect(third.data).toEqual({ id: '1', status: 'v2' });
    expect(fsMock.readFile).toHaveBeenCalledTimes(2);
  });

  it('does not cache when file metadata changes between statBefore and statAfter', async () => {
    const root = await createTmpDir();
    const fixtureFile = join(root, 'fixtures/mid-read.json');
    const cap = makeCap(z.object({ id: z.string(), status: z.string() }), 'fixtures/mid-read.json');

    await writeFile(fixtureFile, JSON.stringify({ id: '1', status: 'v1' }));
    await waitPastRacyWindow();

    // Mutate the file right after readFile finishes so statAfter differs from statBefore
    let injectedOverwrite = false;
    fsMock.readFile.mockImplementation(async (...args) => {
      const content = await fsMock.actualReadFile(...args);
      if (!injectedOverwrite && args[0] === fixtureFile) {
        injectedOverwrite = true;
        await writeFile(fixtureFile, JSON.stringify({ id: '1', status: 'v2' }));
      }
      return content;
    });

    const first = await runSafeReply(cap, root);
    expect(first.data).toEqual({ id: '1', status: 'v1' });

    // Restore normal readFile and wait past racy window; second call must miss cache and read v2
    fsMock.readFile.mockImplementation(fsMock.actualReadFile);
    await waitPastRacyWindow();
    fsMock.readFile.mockClear();

    const second = await runSafeReply(cap, root);
    expect(second.data).toEqual({ id: '1', status: 'v2' });
    expect(fsMock.readFile).toHaveBeenCalledTimes(1);

    const third = await runSafeReply(cap, root);
    expect(third.data).toEqual({ id: '1', status: 'v2' });
    expect(fsMock.readFile).toHaveBeenCalledTimes(1);
  });

  it('immediately throws FixtureReadError when a cached fixture is deleted on disk', async () => {
    const root = await createTmpDir();
    const fixtureFile = join(root, 'fixtures/reply.json');
    await writeFile(fixtureFile, JSON.stringify({ id: '1', status: 'ok' }));
    await waitPastRacyWindow();

    const cap = makeCap(z.object({ id: z.string(), status: z.string() }));
    fsMock.readFile.mockClear();
    const first = await runSafeReply(cap, root);
    const second = await runSafeReply(cap, root);
    expect(first.data).toEqual({ id: '1', status: 'ok' });
    expect(second.data).toEqual({ id: '1', status: 'ok' });
    expect(fsMock.readFile).toHaveBeenCalledTimes(1);

    await unlink(fixtureFile);

    await expect(runSafeReply(cap, root)).rejects.toThrow(FixtureReadError);
    await expect(runSafeReply(cap, root)).rejects.toMatchObject({
      name: 'FixtureReadError',
      causeCode: 'ENOENT',
    });
  });

  it('shares cached raw JSON across output schemas while validating each schema fresh', async () => {
    const root = await createTmpDir();
    const fixtureFile = join(root, 'fixtures/shared.json');
    await writeFile(fixtureFile, JSON.stringify({ id: '1', status: 'ok', extra: 42 }));
    await waitPastRacyWindow();

    const capA = makeCap(z.object({ id: z.string(), status: z.string() }), 'fixtures/shared.json');
    const capB = makeCap(
      z.object({ id: z.string(), status: z.string(), extra: z.number() }),
      'fixtures/shared.json',
    );
    const capC = makeCap(
      z.object({ id: z.string(), requiredMissing: z.boolean() }),
      'fixtures/shared.json',
    );

    fsMock.readFile.mockClear();
    const resA = await runSafeReply(capA, root);
    expect(resA.data).toEqual({ id: '1', status: 'ok' });
    expect(fsMock.readFile).toHaveBeenCalledTimes(1);

    const resB = await runSafeReply(capB, root);
    expect(resB.data).toEqual({ id: '1', status: 'ok', extra: 42 });
    expect(fsMock.readFile).toHaveBeenCalledTimes(1);

    await expect(runSafeReply(capC, root)).rejects.toThrow(FixtureSchemaMismatchError);
    expect(fsMock.readFile).toHaveBeenCalledTimes(1);
  });

  it('prevents caller mutations and mutating Zod transforms from poisoning the cache', async () => {
    const root = await createTmpDir();
    const fixtureFile = join(root, 'fixtures/nested.json');
    await writeFile(
      fixtureFile,
      JSON.stringify({
        items: [{ id: 'a', tags: ['one', 'two'] }],
        meta: { count: 1 },
      }),
    );
    await waitPastRacyWindow();

    const cap = makeCap(
      z.object({
        items: z.array(z.object({ id: z.string(), tags: z.array(z.string()) })),
        meta: z.object({ count: z.number() }),
      }),
      'fixtures/nested.json',
    );

    fsMock.readFile.mockClear();
    const first = await runSafeReply(cap, root);
    const firstData = first.data as {
      items: { id: string; tags: string[] }[];
      meta: { count: number };
    };
    const firstItem = firstData.items[0];
    expect(firstItem).toBeDefined();
    if (firstItem) {
      firstItem.id = 'mutated';
      firstItem.tags.push('injected');
    }
    firstData.meta.count = 999;

    const second = await runSafeReply(cap, root);
    expect(second.data).toEqual({
      items: [{ id: 'a', tags: ['one', 'two'] }],
      meta: { count: 1 },
    });
    expect(fsMock.readFile).toHaveBeenCalledTimes(1);

    // Also verify mutating a cache hit does not poison subsequent hits
    const secondData = second.data as {
      items: { id: string; tags: string[] }[];
      meta: { count: number };
    };
    secondData.items.pop();
    secondData.meta.count = -1;

    const third = await runSafeReply(cap, root);
    expect(third.data).toEqual({
      items: [{ id: 'a', tags: ['one', 'two'] }],
      meta: { count: 1 },
    });
    expect(fsMock.readFile).toHaveBeenCalledTimes(1);

    // Verify a transform that mutates its input in place does not poison cached raw JSON
    const mutatingCap = makeCap(
      z.any().transform((value: { meta: { count: number } }) => {
        value.meta.count += 100;
        return value;
      }),
      'fixtures/nested.json',
      'mutatingTransform',
    );
    const m1 = await runSafeReply(mutatingCap, root);
    const m2 = await runSafeReply(mutatingCap, root);
    expect((m1.data as { meta: { count: number } }).meta.count).toBe(101);
    expect((m2.data as { meta: { count: number } }).meta.count).toBe(101);
    expect(fsMock.readFile).toHaveBeenCalledTimes(1);
  });

  it('never caches invalid JSON or schema-mismatched fixtures and evicts stale entries on corruption', async () => {
    const root = await createTmpDir();
    const fixtureFile = join(root, 'fixtures/reply.json');
    const cap = makeCap(z.object({ id: z.string(), status: z.string() }));

    // Initially invalid JSON
    await writeFile(fixtureFile, '{not valid json');
    await waitPastRacyWindow();
    fsMock.readFile.mockClear();
    await expect(runSafeReply(cap, root)).rejects.toThrow(FixtureReadError);
    await expect(runSafeReply(cap, root)).rejects.toThrow(FixtureReadError);
    expect(fsMock.readFile).toHaveBeenCalledTimes(2);

    // Fix to schema-invalid JSON
    await writeFile(fixtureFile, JSON.stringify({ id: 123 }));
    await waitPastRacyWindow();
    fsMock.readFile.mockClear();
    await expect(runSafeReply(cap, root)).rejects.toThrow(FixtureSchemaMismatchError);
    await expect(runSafeReply(cap, root)).rejects.toThrow(FixtureSchemaMismatchError);
    expect(fsMock.readFile).toHaveBeenCalledTimes(2);

    // Fix to valid JSON -> succeeds and caches
    await writeFile(fixtureFile, JSON.stringify({ id: '1', status: 'ok' }));
    await waitPastRacyWindow();
    fsMock.readFile.mockClear();
    const valid1 = await runSafeReply(cap, root);
    const valid2 = await runSafeReply(cap, root);
    expect(valid1.data).toEqual({ id: '1', status: 'ok' });
    expect(valid2.data).toEqual({ id: '1', status: 'ok' });
    expect(fsMock.readFile).toHaveBeenCalledTimes(1);

    // Corrupt valid cached fixture with schema mismatch -> must fail immediately
    await writeFile(fixtureFile, JSON.stringify({ wrong: true }));
    await expect(runSafeReply(cap, root)).rejects.toThrow(FixtureSchemaMismatchError);

    // Corrupt with invalid JSON -> must fail with FixtureReadError
    await writeFile(fixtureFile, '{{{');
    await expect(runSafeReply(cap, root)).rejects.toThrow(FixtureReadError);
  });

  it('preserves class instances with toJSON(), Buffer, Date, and functions across cold and warm calls', async () => {
    const root = await createTmpDir();
    const richFile = join(root, 'fixtures/rich.json');
    await writeFile(
      richFile,
      JSON.stringify({
        amount: 2500,
        currency: 'USD',
        token: 'secret-token',
        createdAt: '2026-01-15T00:00:00.000Z',
      }),
    );
    await waitPastRacyWindow();

    // Class instance with toJSON()
    const moneyCap = makeCap(
      z
        .object({ amount: z.number(), currency: z.string() })
        .transform((v) => ({ price: new Money(v.amount, v.currency) })),
      'fixtures/rich.json',
      'getMoney',
    );
    fsMock.readFile.mockClear();
    const coldMoney = await runSafeReply(moneyCap, root);
    const warmMoney = await runSafeReply(moneyCap, root);
    expect((coldMoney.data as { price: Money }).price).toBeInstanceOf(Money);
    expect((warmMoney.data as { price: Money }).price).toBeInstanceOf(Money);
    expect(JSON.stringify(warmMoney.data)).toBe(JSON.stringify(coldMoney.data));
    expect(JSON.stringify(warmMoney.data)).toBe('{"price":"2500 USD"}');
    expect(fsMock.readFile).toHaveBeenCalledTimes(1);

    // Buffer stays a real Buffer (not degraded to Uint8Array)
    const bufferCap = makeCap(
      z.object({ token: z.string() }).transform((v) => ({ payload: Buffer.from(v.token, 'utf8') })),
      'fixtures/rich.json',
      'getBuffer',
    );
    const coldBuf = await runSafeReply(bufferCap, root);
    const warmBuf = await runSafeReply(bufferCap, root);
    expect(Buffer.isBuffer((coldBuf.data as { payload: Buffer }).payload)).toBe(true);
    expect(Buffer.isBuffer((warmBuf.data as { payload: Buffer }).payload)).toBe(true);
    expect((warmBuf.data as { payload: Buffer }).payload.toString('utf8')).toBe('secret-token');
    expect(fsMock.readFile).toHaveBeenCalledTimes(1);

    // Date transform returns independent Date instances on each call
    const dateCap = makeCap(
      z.object({ createdAt: z.coerce.date() }),
      'fixtures/rich.json',
      'getDate',
    );
    const d1 = await runSafeReply(dateCap, root);
    const d2 = await runSafeReply(dateCap, root);
    expect((d1.data as { createdAt: Date }).createdAt).toBeInstanceOf(Date);
    expect((d2.data as { createdAt: Date }).createdAt).toBeInstanceOf(Date);
    (d1.data as { createdAt: Date }).createdAt.setUTCFullYear(1999);
    const d3 = await runSafeReply(dateCap, root);
    expect((d3.data as { createdAt: Date }).createdAt.getUTCFullYear()).toBe(2026);
    expect(fsMock.readFile).toHaveBeenCalledTimes(1);

    // Function transform works on both cold and warm hits without DataCloneError
    const fnCap = makeCap(
      z
        .object({ createdAt: z.string() })
        .transform((v) => ({ createdAt: v.createdAt, format: () => v.createdAt })),
      'fixtures/rich.json',
      'getFn',
    );
    const f1 = await runSafeReply(fnCap, root);
    const f2 = await runSafeReply(fnCap, root);
    expect(typeof (f1.data as { format: () => string }).format).toBe('function');
    expect(typeof (f2.data as { format: () => string }).format).toBe('function');
    expect((f2.data as { format: () => string }).format()).toBe('2026-01-15T00:00:00.000Z');
    expect(fsMock.readFile).toHaveBeenCalledTimes(1);
  });

  it('evaluates dynamic .default() and .refine() fresh on every request including cache hits', async () => {
    const root = await createTmpDir();
    const fixtureFile = join(root, 'fixtures/dynamic.json');
    await writeFile(fixtureFile, JSON.stringify({ id: 'dyn-1' }));
    await waitPastRacyWindow();

    let seq = 0;
    let allow = true;
    const dynamicCap = makeCap(
      z
        .object({
          id: z.string(),
          requestSeq: z
            .number()
            .optional()
            .default(() => ++seq),
        })
        .refine(() => allow, { message: 'dynamic gate closed' }),
      'fixtures/dynamic.json',
      'getDynamic',
    );

    fsMock.readFile.mockClear();
    const first = await runSafeReply(dynamicCap, root);
    expect(first.data).toEqual({ id: 'dyn-1', requestSeq: 1 });
    expect(fsMock.readFile).toHaveBeenCalledTimes(1);

    // Warm hit re-evaluates .default() without re-reading disk
    const second = await runSafeReply(dynamicCap, root);
    expect(second.data).toEqual({ id: 'dyn-1', requestSeq: 2 });
    expect(fsMock.readFile).toHaveBeenCalledTimes(1);

    // Dynamic .refine() fails on warm hit when predicate flips to false
    allow = false;
    await expect(runSafeReply(dynamicCap, root)).rejects.toThrow(FixtureSchemaMismatchError);
    expect(fsMock.readFile).toHaveBeenCalledTimes(1);

    // Dynamic .refine() succeeds again when predicate flips back to true
    allow = true;
    const fourth = await runSafeReply(dynamicCap, root);
    expect(fourth.data).toEqual({ id: 'dyn-1', requestSeq: 4 });
    expect(fsMock.readFile).toHaveBeenCalledTimes(1);
  });

  it('enforces the 64-entry LRU cache bound with hits, recency refresh, and eviction', async () => {
    const root = await createTmpDir();
    const cap = makeCap(z.object({ index: z.number() }));

    for (let i = 0; i < 80; i++) {
      const file = join(root, `fixtures/item-${i}.json`);
      await writeFile(file, JSON.stringify({ index: i }));
    }
    await waitPastRacyWindow();

    fsMock.readFile.mockClear();

    // Populate cache to exact 64-entry capacity: [item-0, item-1, ..., item-63]
    for (let i = 0; i < 64; i++) {
      const res = await runSafeReply(cap, root, `fixtures/item-${i}.json`);
      expect(res.data).toEqual({ index: i });
    }
    expect(fsMock.readFile).toHaveBeenCalledTimes(64);

    // Re-read item-0 -> cache hit AND refreshes recency so item-1 becomes oldest
    const hit0 = await runSafeReply(cap, root, 'fixtures/item-0.json');
    expect(hit0.data).toEqual({ index: 0 });
    expect(fsMock.readFile).toHaveBeenCalledTimes(64);

    // Reading item-64 misses disk and evicts oldest (item-1), NOT refreshed item-0
    const miss64 = await runSafeReply(cap, root, 'fixtures/item-64.json');
    expect(miss64.data).toEqual({ index: 64 });
    expect(fsMock.readFile).toHaveBeenCalledTimes(65);

    // item-0 is still cached (recency refresh worked)
    const stillHit0 = await runSafeReply(cap, root, 'fixtures/item-0.json');
    expect(stillHit0.data).toEqual({ index: 0 });
    expect(fsMock.readFile).toHaveBeenCalledTimes(65);

    // item-1 was evicted -> must re-read from disk (evicting item-2)
    const evicted1 = await runSafeReply(cap, root, 'fixtures/item-1.json');
    expect(evicted1.data).toEqual({ index: 1 });
    expect(fsMock.readFile).toHaveBeenCalledTimes(66);

    // Read remaining item-65..item-79 (15 misses, evicting item-3..item-17)
    for (let i = 65; i < 80; i++) {
      const res = await runSafeReply(cap, root, `fixtures/item-${i}.json`);
      expect(res.data).toEqual({ index: i });
    }
    expect(fsMock.readFile).toHaveBeenCalledTimes(81);

    // Recently read item-79 is a cache hit
    const hit79 = await runSafeReply(cap, root, 'fixtures/item-79.json');
    expect(hit79.data).toEqual({ index: 79 });
    expect(fsMock.readFile).toHaveBeenCalledTimes(81);

    // Evicted item-10 requires a fresh disk read
    const evicted10 = await runSafeReply(cap, root, 'fixtures/item-10.json');
    expect(evicted10.data).toEqual({ index: 10 });
    expect(fsMock.readFile).toHaveBeenCalledTimes(82);
  });
});
