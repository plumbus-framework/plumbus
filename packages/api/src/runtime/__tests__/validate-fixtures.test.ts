import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type CapabilityContract, defineCapability } from '@plumbus/core';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { ApiManifest, ApiManifestEntry } from '../../manifest/types.js';
import { validateTestFixtures } from '../validate-fixtures.js';

describe('validateTestFixtures', () => {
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
      `plumbus-validate-fixtures-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    await mkdir(join(tmpDir, 'fixtures'), { recursive: true });
    return tmpDir;
  }

  it('preserves exact deterministic finding ordering across 200 mixed capabilities', async () => {
    const root = await createTmpDir();
    const capabilities: CapabilityContract[] = [];
    const expose: ApiManifestEntry[] = [];
    const expectedFindings: { capability: string; code: string; operationId: string }[] = [];

    const writes: Promise<void>[] = [];

    for (let i = 0; i < 200; i++) {
      const name = `cap${i}`;
      const operationId = `op${i}`;
      const capabilityKey = `dom.${name}`;
      const kindBucket = i % 6;

      // 0: valid, 1: missing, 2: malformed JSON, 3: schema mismatch, 4: escaped path, 5: no fixture
      let fixture: string | undefined;
      if (kindBucket === 0) {
        fixture = `fixtures/valid_${i}.json`;
        writes.push(writeFile(join(root, fixture), JSON.stringify({ id: `id_${i}`, ok: true })));
      } else if (kindBucket === 1) {
        fixture = `fixtures/missing_${i}.json`;
        expectedFindings.push({
          capability: capabilityKey,
          code: 'test.fixture-read-failed',
          operationId,
        });
      } else if (kindBucket === 2) {
        fixture = `fixtures/malformed_${i}.json`;
        writes.push(writeFile(join(root, fixture), '{invalid json'));
        expectedFindings.push({
          capability: capabilityKey,
          code: 'test.fixture-read-failed',
          operationId,
        });
      } else if (kindBucket === 3) {
        fixture = `fixtures/mismatch_${i}.json`;
        writes.push(writeFile(join(root, fixture), JSON.stringify({ id: i, ok: 'not-bool' })));
        expectedFindings.push({
          capability: capabilityKey,
          code: 'test.fixture-schema-mismatch',
          operationId,
        });
      } else if (kindBucket === 4) {
        fixture = `../escape_${i}.json`;
        expectedFindings.push({
          capability: capabilityKey,
          code: 'test.fixture-path-escape',
          operationId,
        });
      }

      const cap = defineCapability({
        name,
        kind: 'query',
        domain: 'dom',
        exposeAs: ['api'],
        api: {
          operationId,
          method: 'GET',
          path: `/cap-${i}`,
          ...(fixture
            ? {
                test: {
                  enabled: true,
                  modes: ['safe-reply'],
                  safeReply: { fixture },
                },
              }
            : {}),
        },
        input: z.object({}),
        output: z.object({ id: z.string(), ok: z.boolean() }),
        access: { roles: ['user'] },
        effects: { data: [], events: [], external: [], ai: false },
        handler: async () => ({ id: 'x', ok: true }),
      });

      capabilities.push(cap);
      expose.push({
        capability: capabilityKey,
        operationId,
        method: 'GET',
        path: `/cap-${i}`,
        ...(fixture
          ? {
              test: {
                enabled: true,
                modes: ['safe-reply'],
                safeReply: { fixture },
              },
            }
          : {}),
      });
    }

    await Promise.all(writes);

    const manifest: ApiManifest = {
      apiVersion: 'plumbus.dev/v1',
      name: 'deterministic-bench',
      basePath: '/api/v1',
      expose,
    };

    const findings = await validateTestFixtures(capabilities, root, manifest);
    expect(
      findings.map((f) => ({
        capability: f.capability,
        code: f.code,
        operationId: f.operationId,
      })),
    ).toEqual(expectedFindings);
  });

  it('preserves first-match manifest entry semantics when duplicate entries exist', async () => {
    const root = await createTmpDir();
    await writeFile(join(root, 'fixtures/first.json'), JSON.stringify({ id: '1', ok: true }));

    const cap = defineCapability({
      name: 'dupCap',
      kind: 'query',
      domain: 'dom',
      exposeAs: ['api'],
      api: {
        operationId: 'dupCap',
        method: 'GET',
        path: '/dup',
      },
      input: z.object({}),
      output: z.object({ id: z.string(), ok: z.boolean() }),
      access: { roles: ['user'] },
      effects: { data: [], events: [], external: [], ai: false },
      handler: async () => ({ id: '1', ok: true }),
    });

    const manifest: ApiManifest = {
      apiVersion: 'plumbus.dev/v1',
      name: 'dup-test',
      basePath: '/api/v1',
      expose: [
        {
          capability: 'dom.dupCap',
          operationId: 'firstOp',
          method: 'GET',
          path: '/dup',
          test: {
            enabled: true,
            modes: ['safe-reply'],
            safeReply: { fixture: 'fixtures/first.json' },
          },
        },
        {
          capability: 'dom.dupCap',
          operationId: 'secondOp',
          method: 'GET',
          path: '/dup-2',
          test: {
            enabled: true,
            modes: ['safe-reply'],
            safeReply: { fixture: 'fixtures/missing.json' },
          },
        },
      ],
    };

    const findings = await validateTestFixtures([cap], root, manifest);
    expect(findings).toEqual([]);
  });
});
