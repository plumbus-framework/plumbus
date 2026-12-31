import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Fastify from 'fastify';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { registerCapabilityRoute, type RouteGeneratorConfig } from '../../api/index.js';
import { createInMemoryQueue } from '../../events/index.js';
import type { CapabilityContract } from '../../types/capability.js';
import { generateAll, generateClientFunction } from '../commands/generate.js';

function reportCapability(name: string, kind: CapabilityContract['kind']): CapabilityContract {
  return {
    domain: 'billing',
    name,
    kind,
    input: z.object({ id: z.string() }),
    output: z.object({ data: z.string() }),
    access: { public: true },
    effects: { data: [], events: [], external: [], ai: false },
    handler: async (_ctx, input) => ({ data: input.id }),
  };
}

describe('generated clients against capability routes', () => {
  it('type-checks clients with the Node fetch definitions and no DOM library', () => {
    const dir = mkdtempSync(join(tmpdir(), 'plumbus-node-client-'));
    try {
      generateAll(
        [
          reportCapability('getReport', 'query'),
          reportCapability('saveReport', 'action'),
          reportCapability('runReport', 'job'),
        ],
        dir,
      );
      const program = ts.createProgram([join(dir, 'clients/api.ts')], {
        strict: true,
        noEmit: true,
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.Node16,
        lib: ['lib.es2022.d.ts'],
        typeRoots: [resolve('node_modules/@types')],
        types: ['node'],
        skipLibCheck: true,
      });
      expect(
        ts
          .getPreEmitDiagnostics(program)
          .map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n')),
      ).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    'query',
    'action',
    'job',
    'queued job',
  ] as const)('unwraps exactly one successful %s envelope and rejects invalid input', async (kind) => {
    const cap = reportCapability('runReport', kind === 'queued job' ? 'job' : kind);
    const app = Fastify();
    const db = {
      insert: () => ({ values: (row: unknown) => ({ returning: async () => [row] }) }),
    } as unknown as RouteGeneratorConfig['db'];
    registerCapabilityRoute(app, cap, {
      db,
      authAdapter: { authenticate: async () => null },
      createDependencies: (auth) => ({ auth, data: {}, audit: { record: vi.fn() } }),
      jobQueue: kind === 'queued job' ? createInMemoryQueue() : undefined,
    });

    const source = generateClientFunction(cap);
    const js = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const client: Record<string, any> = {};
    const wire: Array<{ status: number; body: unknown }> = [];
    const fetch = async (
      url: string,
      init: { method: 'GET' | 'POST'; body?: string; headers: Record<string, string> },
    ) => {
      const response = await app.inject({
        url,
        method: init.method,
        headers: init.headers,
        payload: init.body,
      });
      wire.push({ status: response.statusCode, body: response.json() });
      return new Response(response.body, { status: response.statusCode });
    };
    new Function('exports', 'fetch', js)(client, fetch);

    try {
      const queued = kind === 'queued job';
      const expected = queued ? { jobId: expect.any(String), status: 'accepted' } : { data: 'r1' };
      const result = await client.runReport({ id: 'r1' });
      expect(wire).toEqual([{ status: queued ? 202 : 200, body: { data: expected } }]);
      expect(result).toEqual(expected);
      await expect(client.runReport({})).rejects.toThrow('Request failed: 400');
      if (cap.kind === 'job') {
        expect(source).toContain(
          'Promise<RunReportOutput | { jobId: string; status: "accepted" }>',
        );
      }
    } finally {
      await app.close();
    }
  });
});
