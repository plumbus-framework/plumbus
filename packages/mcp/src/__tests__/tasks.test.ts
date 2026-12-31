import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  CancelTaskResultSchema,
  GetTaskPayloadResultSchema,
  GetTaskResultSchema,
  ListTasksResultSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { CapabilityRegistry, defineCapability } from '@plumbus/core';
import { createTestContext } from '@plumbus/core/testing';
import { z } from '@plumbus/core/zod';
import { describe, expect, it } from 'vitest';
import { createMcpServer, getMcpTaskRegistryStats, mcpSessionBinding } from '../server.js';
import { mcpTaskEntity, mcpTaskEntityWithSessionBinding } from '../tasks/mcp-task-entity.js';
import { createTestMcpServer } from '../testing/create-test-mcp-server.js';

const slowReport = defineCapability({
  name: 'slowReport',
  kind: 'job',
  domain: 'reports',
  description: 'Generate a slow report (test fixture)',
  input: z.object({ items: z.number() }),
  output: z.object({ done: z.boolean(), processed: z.number() }),
  access: { roles: ['user'] },
  effects: { data: [], events: [], external: [], ai: false },
  exposeAs: ['mcp'],
  mcp: { description: 'Test slow report' },
  async handler(ctx, input) {
    for (let i = 1; i <= input.items; i++) {
      ctx.progress?.report({ progress: i, total: input.items });
      await new Promise((r) => setTimeout(r, 5));
    }
    return { done: true, processed: input.items };
  },
});

describe('MCP tasks for kind:job', () => {
  it('runs a job through the tasks model end-to-end', async () => {
    const { client, close } = await createTestMcpServer({
      capabilities: [slowReport],
      entities: [mcpTaskEntity],
      auth: { userId: 'u1', roles: ['user'], scopes: [], provider: 'mcp' },
    });
    try {
      const createResult = (await client.callTool({
        name: 'reports.slowReport',
        arguments: { items: 3 },
        _meta: { taskMetadata: {} },
      } as any)) as any;
      const taskId: string = createResult.task.taskId;
      expect(taskId).toBeDefined();
      expect(createResult.task.status).toBe('working');

      let status: string = 'working';
      for (let i = 0; i < 30 && status === 'working'; i++) {
        const got = await client.request(
          { method: 'tasks/get', params: { taskId } },
          GetTaskResultSchema,
        );
        status = got.status;
        if (status === 'working') await new Promise((r) => setTimeout(r, 10));
      }
      expect(status).toBe('completed');

      const payload = await client.request(
        { method: 'tasks/result', params: { taskId } },
        GetTaskPayloadResultSchema,
      );
      expect(payload.done).toBe(true);
      expect(payload.processed).toBe(3);
    } finally {
      await close();
    }
  });

  it('persists reported progress onto the task row through the background context', async () => {
    const observed: unknown[] = [];
    const reportsProgress = defineCapability({
      name: 'reportsProgress',
      kind: 'job',
      domain: 'reports',
      description: 'Reports progress and reads it back off its own task row',
      input: z.object({}),
      output: z.object({ done: z.boolean() }),
      access: { roles: ['user'] },
      effects: { data: [], events: [], external: [], ai: false },
      exposeAs: ['mcp'],
      mcp: { description: 'Progress probe' },
      async handler(ctx) {
        ctx.progress?.report({ progress: 1, total: 2, message: 'halfway' });
        // recordProgress is fire-and-forget; let the write settle before reading.
        await new Promise((r) => setTimeout(r, 20));
        const rows = (await ctx.data.McpTask?.findMany()) as
          | Array<{ lastProgressJson?: unknown }>
          | undefined;
        observed.push(...(rows ?? []).map((row) => row.lastProgressJson));
        return { done: true };
      },
    });

    const { client, close } = await createTestMcpServer({
      capabilities: [reportsProgress],
      entities: [mcpTaskEntity],
      auth: { userId: 'u1', roles: ['user'], scopes: [], provider: 'mcp' },
    });
    try {
      const created = (await client.callTool({
        name: 'reports.reportsProgress',
        arguments: {},
        _meta: { taskMetadata: {} },
      } as any)) as any;
      const taskId: string = created.task.taskId;

      let status: string = 'working';
      for (let i = 0; i < 30 && status === 'working'; i++) {
        const got = await client.request(
          { method: 'tasks/get', params: { taskId } },
          GetTaskResultSchema,
        );
        status = got.status;
        if (status === 'working') await new Promise((r) => setTimeout(r, 10));
      }
      expect(status).toBe('completed');
      expect(observed).toEqual([{ progress: 1, total: 2, message: 'halfway' }]);
    } finally {
      await close();
    }
  });

  it('cancels a running task and marks it cancelled', async () => {
    const longJob = defineCapability({
      name: 'longJob',
      kind: 'job',
      domain: 'reports',
      description: 'A job that respects ctx.signal',
      input: z.object({}),
      output: z.object({ done: z.boolean() }),
      access: { roles: ['user'] },
      effects: { data: [], events: [], external: [], ai: false },
      exposeAs: ['mcp'],
      mcp: { description: 'Cancellable job' },
      async handler(ctx) {
        for (let i = 0; i < 50; i++) {
          if (ctx.signal?.aborted) return { done: false };
          await new Promise((r) => setTimeout(r, 5));
        }
        return { done: true };
      },
    });
    const { client, close } = await createTestMcpServer({
      capabilities: [longJob],
      entities: [mcpTaskEntity],
      auth: { userId: 'u1', roles: ['user'], scopes: [], provider: 'mcp' },
    });
    try {
      const created = (await client.callTool({
        name: 'reports.longJob',
        arguments: {},
        _meta: { taskMetadata: {} },
      } as any)) as any;
      const taskId: string = created.task.taskId;
      await new Promise((r) => setTimeout(r, 10));
      const cancelled = await client.request(
        { method: 'tasks/cancel', params: { taskId } },
        CancelTaskResultSchema,
      );
      expect(['cancelled', 'working']).toContain(cancelled.status);
      await new Promise((r) => setTimeout(r, 30));
      const final = await client.request(
        { method: 'tasks/get', params: { taskId } },
        GetTaskResultSchema,
      );
      expect(final.status).toBe('cancelled');
      expect(getMcpTaskRegistryStats().activeAbortControllers).toBe(0);
    } finally {
      await close();
    }
  });

  it('does not leak taskAbortRegistry entries when dispatching via jobQueue', async () => {
    const before = getMcpTaskRegistryStats().activeAbortControllers;
    const published: unknown[] = [];
    const jobQueue = {
      async publish(envelope: unknown) {
        published.push(envelope);
      },
      subscribe() {
        return () => {};
      },
      async close() {},
    };
    const fakeDb = {
      insert: () => ({
        values: () => ({
          returning: async () => [{ id: 'job-1' }],
        }),
      }),
      update: () => ({
        set: () => ({
          where: async () => [],
        }),
      }),
    };
    const { client, close } = await createTestMcpServer({
      capabilities: [slowReport],
      entities: [mcpTaskEntity],
      auth: { userId: 'u1', roles: ['user'], scopes: [], provider: 'mcp' },
      jobQueue: jobQueue as any,
      db: fakeDb as any,
    });
    try {
      const created = (await client.callTool({
        name: 'reports.slowReport',
        arguments: { items: 2 },
        _meta: { taskMetadata: {} },
      } as any)) as any;
      expect(created.isError).not.toBe(true);
      expect(published).toHaveLength(1);
      expect(getMcpTaskRegistryStats().activeAbortControllers).toBe(before);
    } finally {
      await close();
    }
  });

  it('runs durable tasks/list queries concurrently and deduplicates with own rows first', async () => {
    const sessionId = 'sess-parallel-list';
    const binding = mcpSessionBinding(sessionId);
    const now = new Date();
    const rows = [
      {
        id: 't-unbound',
        tenantId: 't1',
        userId: 'u1',
        capabilityName: 'reports.slowReport',
        capabilityDomain: 'reports',
        status: 'completed' as const,
        sessionBinding: null,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 't-own',
        tenantId: 't1',
        userId: 'u1',
        capabilityName: 'reports.slowReport',
        capabilityDomain: 'reports',
        status: 'working' as const,
        sessionBinding: binding,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 't-other',
        tenantId: 't1',
        userId: 'u1',
        capabilityName: 'reports.slowReport',
        capabilityDomain: 'reports',
        status: 'working' as const,
        sessionBinding: mcpSessionBinding('other-session'),
        createdAt: now,
        updatedAt: now,
      },
    ];

    let inFlight = 0;
    let peakConcurrency = 0;
    const repo = {
      async findMany(q?: Record<string, unknown>) {
        inFlight++;
        if (inFlight > peakConcurrency) peakConcurrency = inFlight;
        try {
          await new Promise((r) => setTimeout(r, 10));
          return rows.filter((row) =>
            Object.entries(q ?? {}).every(([k, v]) => (row as Record<string, unknown>)[k] === v),
          );
        } finally {
          inFlight--;
        }
      },
      async findById() {
        return null;
      },
      async create() {
        return {};
      },
      async update() {
        return {};
      },
    };

    const baseCtx = createTestContext({ entities: [mcpTaskEntityWithSessionBinding] });
    const server = createMcpServer({
      registry: new CapabilityRegistry(),
      db: {} as never,
      durableTaskSessionBinding: true,
      authAdapter: {
        async authenticate() {
          return { userId: 'u1', tenantId: 't1', roles: ['user'], scopes: [], provider: 'mcp' };
        },
      },
      createDependencies: (auth) => ({
        auth,
        data: { ...baseCtx.data, McpTask: repo } as never,
        events: baseCtx.events,
        flows: baseCtx.flows,
        audit: baseCtx.audit,
        logger: baseCtx.logger,
        time: baseCtx.time,
        config: baseCtx.config,
        translations: baseCtx.translations,
        ai: baseCtx.ai,
      }),
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    serverTransport.sessionId = sessionId;
    await server.connect(serverTransport);
    const client = new Client({ name: 'test-parallel-list', version: '0.0.0' });
    await client.connect(clientTransport);
    try {
      const listed = await client.request(
        { method: 'tasks/list', params: {} },
        ListTasksResultSchema,
      );
      expect(peakConcurrency).toBe(2);
      expect(listed.tasks.map((t) => t.taskId)).toEqual(['t-own', 't-unbound']);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('avoids redundant findById on tasks/cancel when update returns the updated row, and falls back for void-returning mocks', async () => {
    const now = new Date();
    const makeServer = (returnRowOnUpdate: boolean) => {
      const store = new Map<string, Record<string, unknown>>([
        [
          't-working',
          {
            id: 't-working',
            tenantId: 't1',
            userId: 'u1',
            capabilityName: 'reports.slowReport',
            capabilityDomain: 'reports',
            status: 'working',
            createdAt: now,
            updatedAt: now,
          },
        ],
        [
          't-done',
          {
            id: 't-done',
            tenantId: 't1',
            userId: 'u1',
            capabilityName: 'reports.slowReport',
            capabilityDomain: 'reports',
            status: 'completed',
            createdAt: now,
            updatedAt: now,
          },
        ],
      ]);
      const counts = { findById: 0, update: 0 };
      const repo = {
        async findById(id: string) {
          counts.findById++;
          const r = store.get(id);
          return r ? { ...r } : null;
        },
        async update(id: string, upd: Record<string, unknown>) {
          counts.update++;
          const r = store.get(id);
          if (r) Object.assign(r, upd);
          return returnRowOnUpdate && r ? { ...r } : undefined;
        },
        async findMany() {
          return [];
        },
        async create() {
          return {};
        },
      };
      const baseCtx = createTestContext({ entities: [mcpTaskEntity] });
      const server = createMcpServer({
        registry: new CapabilityRegistry(),
        db: {} as never,
        authAdapter: {
          async authenticate() {
            return { userId: 'u1', tenantId: 't1', roles: ['user'], scopes: [], provider: 'mcp' };
          },
        },
        createDependencies: (auth) => ({
          auth,
          data: { ...baseCtx.data, McpTask: repo } as never,
          events: baseCtx.events,
          flows: baseCtx.flows,
          audit: baseCtx.audit,
          logger: baseCtx.logger,
          time: baseCtx.time,
          config: baseCtx.config,
          translations: baseCtx.translations,
          ai: baseCtx.ai,
        }),
      });
      return { server, counts };
    };

    // Standard repo: update() returns the updated row → 1 findById + 1 update for working, 1 findById + 0 update for terminal
    {
      const { server, counts } = makeServer(true);
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await server.connect(st);
      const client = new Client({ name: 'test-cancel-std', version: '0.0.0' });
      await client.connect(ct);
      try {
        const resWorking = await client.request(
          { method: 'tasks/cancel', params: { taskId: 't-working' } },
          CancelTaskResultSchema,
        );
        expect(resWorking.status).toBe('cancelled');
        expect(counts).toEqual({ findById: 1, update: 1 });

        counts.findById = 0;
        counts.update = 0;
        const resDone = await client.request(
          { method: 'tasks/cancel', params: { taskId: 't-done' } },
          CancelTaskResultSchema,
        );
        expect(resDone.status).toBe('completed');
        expect(counts).toEqual({ findById: 1, update: 0 });
      } finally {
        await client.close();
        await server.close();
      }
    }

    // Minimal void-returning mock repo: gracefully falls back to getByIdScoped
    {
      const { server, counts } = makeServer(false);
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await server.connect(st);
      const client = new Client({ name: 'test-cancel-void', version: '0.0.0' });
      await client.connect(ct);
      try {
        const resWorking = await client.request(
          { method: 'tasks/cancel', params: { taskId: 't-working' } },
          CancelTaskResultSchema,
        );
        expect(resWorking.status).toBe('cancelled');
        expect(counts).toEqual({ findById: 2, update: 1 });
      } finally {
        await client.close();
        await server.close();
      }
    }
  });
});
