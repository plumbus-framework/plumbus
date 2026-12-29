import { mkdir, rm, unlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineCapability } from '@plumbus/core';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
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

/** Backdate a file's mtime/atime so it is outside the racy-mtime window and eligible for cache hits. */
async function backdateFile(filePath: string, secondsAgo = 60): Promise<void> {
  const past = new Date(Date.now() - secondsAgo * 1000);
  await utimes(filePath, past, past);
}

describe('runSafeReply caching and invalidation', () => {
  let tmpDir = '';

  afterEach(async () => {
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

    // Populate steady-state cache (file older than racy window), verify hit, then edit on disk
    await backdateFile(fixtureFile, 60);
    const cachedHit1 = await runSafeReply(cap, root);
    const cachedHit2 = await runSafeReply(cap, root);
    expect(cachedHit1.data).toEqual({ id: '1', status: 'v2' });
    expect(cachedHit2.data).toEqual({ id: '1', status: 'v2' });

    await writeFile(fixtureFile, JSON.stringify({ id: '1', status: 'v3-updated' }));
    const afterEdit = await runSafeReply(cap, root);
    expect(afterEdit.data).toEqual({ id: '1', status: 'v3-updated' });
  });

  it('immediately throws FixtureReadError when a cached fixture is deleted on disk', async () => {
    const root = await createTmpDir();
    const fixtureFile = join(root, 'fixtures/reply.json');
    await writeFile(fixtureFile, JSON.stringify({ id: '1', status: 'ok' }));
    await backdateFile(fixtureFile, 60);

    const cap = makeCap(z.object({ id: z.string(), status: z.string() }));
    const first = await runSafeReply(cap, root);
    expect(first.data).toEqual({ id: '1', status: 'ok' });

    await unlink(fixtureFile);

    await expect(runSafeReply(cap, root)).rejects.toThrow(FixtureReadError);
    await expect(runSafeReply(cap, root)).rejects.toMatchObject({
      name: 'FixtureReadError',
      causeCode: 'ENOENT',
    });
  });

  it('isolates cache entries per output schema for the same fixture path', async () => {
    const root = await createTmpDir();
    const fixtureFile = join(root, 'fixtures/shared.json');
    await writeFile(fixtureFile, JSON.stringify({ id: '1', status: 'ok', extra: 42 }));
    await backdateFile(fixtureFile, 60);

    const capA = makeCap(z.object({ id: z.string(), status: z.string() }), 'fixtures/shared.json');
    const capB = makeCap(
      z.object({ id: z.string(), status: z.string(), extra: z.number() }),
      'fixtures/shared.json',
    );
    const capC = makeCap(
      z.object({ id: z.string(), requiredMissing: z.boolean() }),
      'fixtures/shared.json',
    );

    const resA = await runSafeReply(capA, root);
    expect(resA.data).toEqual({ id: '1', status: 'ok' });

    const resB = await runSafeReply(capB, root);
    expect(resB.data).toEqual({ id: '1', status: 'ok', extra: 42 });

    await expect(runSafeReply(capC, root)).rejects.toThrow(FixtureSchemaMismatchError);
  });

  it('prevents caller mutations of returned payload from poisoning the cache', async () => {
    const root = await createTmpDir();
    const fixtureFile = join(root, 'fixtures/nested.json');
    await writeFile(
      fixtureFile,
      JSON.stringify({
        items: [{ id: 'a', tags: ['one', 'two'] }],
        meta: { count: 1 },
      }),
    );
    await backdateFile(fixtureFile, 60);

    const cap = makeCap(
      z.object({
        items: z.array(z.object({ id: z.string(), tags: z.array(z.string()) })),
        meta: z.object({ count: z.number() }),
      }),
      'fixtures/nested.json',
    );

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
  });

  it('never caches invalid JSON or schema-mismatched fixtures and evicts stale entries on corruption', async () => {
    const root = await createTmpDir();
    const fixtureFile = join(root, 'fixtures/reply.json');
    const cap = makeCap(z.object({ id: z.string(), status: z.string() }));

    // Initially invalid JSON
    await writeFile(fixtureFile, '{not valid json');
    await backdateFile(fixtureFile, 60);
    await expect(runSafeReply(cap, root)).rejects.toThrow(FixtureReadError);

    // Fix to schema-invalid JSON
    await writeFile(fixtureFile, JSON.stringify({ id: 123 }));
    await backdateFile(fixtureFile, 50);
    await expect(runSafeReply(cap, root)).rejects.toThrow(FixtureSchemaMismatchError);

    // Fix to valid JSON -> succeeds and caches
    await writeFile(fixtureFile, JSON.stringify({ id: '1', status: 'ok' }));
    await backdateFile(fixtureFile, 40);
    const valid = await runSafeReply(cap, root);
    expect(valid.data).toEqual({ id: '1', status: 'ok' });

    // Corrupt valid cached fixture with schema mismatch -> must fail immediately
    await writeFile(fixtureFile, JSON.stringify({ wrong: true }));
    await expect(runSafeReply(cap, root)).rejects.toThrow(FixtureSchemaMismatchError);

    // Corrupt with invalid JSON -> must fail with FixtureReadError
    await writeFile(fixtureFile, '{{{');
    await expect(runSafeReply(cap, root)).rejects.toThrow(FixtureReadError);
  });

  it('supports Zod transforms returning Date and gracefully handles uncloneable outputs', async () => {
    const root = await createTmpDir();
    const dateFile = join(root, 'fixtures/date.json');
    await writeFile(dateFile, JSON.stringify({ createdAt: '2026-01-15T00:00:00.000Z' }));
    await backdateFile(dateFile, 60);

    const dateCap = makeCap(
      z.object({ createdAt: z.coerce.date() }),
      'fixtures/date.json',
      'getDate',
    );
    const d1 = await runSafeReply(dateCap, root);
    const d2 = await runSafeReply(dateCap, root);
    expect((d1.data as { createdAt: Date }).createdAt).toBeInstanceOf(Date);
    expect((d2.data as { createdAt: Date }).createdAt).toBeInstanceOf(Date);
    // Mutating the returned Date must not mutate the cached Date
    (d1.data as { createdAt: Date }).createdAt.setUTCFullYear(1999);
    const d3 = await runSafeReply(dateCap, root);
    expect((d3.data as { createdAt: Date }).createdAt.getUTCFullYear()).toBe(2026);

    // Uncloneable Zod transform output (function) still succeeds without throwing DataCloneError
    const fnCap = makeCap(
      z
        .object({ createdAt: z.string() })
        .transform((v) => ({ createdAt: v.createdAt, format: () => v.createdAt })),
      'fixtures/date.json',
      'getFn',
    );
    const f1 = await runSafeReply(fnCap, root);
    expect(typeof (f1.data as { format: () => string }).format).toBe('function');
    expect((f1.data as { format: () => string }).format()).toBe('2026-01-15T00:00:00.000Z');
  });

  it('bounds per-schema cache size without errors when accessing many fixture paths', async () => {
    const root = await createTmpDir();
    const cap = makeCap(z.object({ index: z.number() }));

    for (let i = 0; i < 80; i++) {
      const file = join(root, `fixtures/item-${i}.json`);
      await writeFile(file, JSON.stringify({ index: i }));
      await backdateFile(file, 60);
    }

    for (let i = 0; i < 80; i++) {
      const res = await runSafeReply(cap, root, `fixtures/item-${i}.json`);
      expect(res.data).toEqual({ index: i });
    }
    // Re-reading evicted early entries still works cleanly
    const reRead = await runSafeReply(cap, root, 'fixtures/item-0.json');
    expect(reRead.data).toEqual({ index: 0 });
  });
});
