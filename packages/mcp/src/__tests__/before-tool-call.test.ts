import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { GetTaskResultSchema, ListTasksResultSchema } from '@modelcontextprotocol/sdk/types.js';
import {
  type AuthContext,
  CapabilityRegistry,
  type ContextDependencies,
  defineCapability,
  PlumbusError,
} from '@plumbus/core';
import { createTestContext } from '@plumbus/core/testing';
import { z } from '@plumbus/core/zod';
import { describe, expect, it } from 'vitest';
import { createMcpServer } from '../server.js';
import { mcpTaskEntity } from '../tasks/mcp-task-entity.js';
import { createTestMcpServer } from '../testing/create-test-mcp-server.js';
import type { McpBeforeToolCallInfo, McpServerConfig, McpToolCallInfo } from '../types.js';

const auth: AuthContext = {
  userId: 'u1',
  roles: ['user'],
  scopes: [],
  tenantId: 't1',
  provider: 'mcp',
};

function makeWriteTool(events: string[]) {
  return defineCapability({
    name: 'recordThing',
    domain: 'audit',
    description: 'Write tool used to observe hook ordering',
    kind: 'action',
    exposeAs: ['mcp'],
    mcp: { name: 'record_thing' },
    access: { roles: ['user'] },
    input: z.object({ note: z.string() }),
    output: z.object({ ok: z.boolean() }),
    effects: { data: [], events: [], external: [], ai: false },
    handler: async () => {
      events.push('handler');
      return { ok: true };
    },
  });
}

function makeJobTool(events: string[]) {
  return defineCapability({
    name: 'longJob',
    domain: 'audit',
    description: 'Job tool used to observe the task path',
    kind: 'job',
    exposeAs: ['mcp'],
    access: { roles: ['user'] },
    input: z.object({}),
    output: z.object({ done: z.boolean() }),
    effects: { data: [], events: [], external: [], ai: false },
    handler: async () => {
      events.push('handler');
      return { done: true };
    },
  });
}

function parseText(result: unknown): Record<string, unknown> {
  const content = (result as { content: Array<{ text: string }> }).content;
  return JSON.parse(content[0]?.text ?? '{}') as Record<string, unknown>;
}

describe('McpServerConfig.beforeToolCall', () => {
  it('runs before the handler with the canonical name and no arguments', async () => {
    const events: string[] = [];
    const seen: McpBeforeToolCallInfo[] = [];
    const { client, close } = await createTestMcpServer({
      capabilities: [makeWriteTool(events)],
      auth,
      beforeToolCall: async (info) => {
        await new Promise((r) => setTimeout(r, 5));
        seen.push(info);
        events.push('before');
      },
    });
    try {
      const result = await client.callTool({ name: 'record_thing', arguments: { note: 'x' } });
      expect(result.isError).not.toBe(true);
      expect(events).toEqual(['before', 'handler']);
      expect(seen).toEqual([
        {
          capabilityName: 'audit.recordThing',
          domain: 'audit',
          kind: 'action',
          userId: 'u1',
          tenantId: 't1',
          sessionId: undefined,
          provider: 'mcp',
          task: false,
        },
      ]);
    } finally {
      await close();
    }
  });

  it('refuses the call without running the handler when the hook throws a PlumbusError', async () => {
    const events: string[] = [];
    const { client, close } = await createTestMcpServer({
      capabilities: [makeWriteTool(events)],
      auth,
      beforeToolCall: () => {
        throw new PlumbusError('conflict', 'audit ledger is busy', { retryable: true });
      },
    });
    try {
      const result = await client.callTool({ name: 'record_thing', arguments: { note: 'x' } });
      expect(result.isError).toBe(true);
      expect(parseText(result)).toMatchObject({
        code: 'conflict',
        message: 'audit ledger is busy',
      });
      expect(events).toEqual([]);
    } finally {
      await close();
    }
  });

  it('keeps a forbidden refusal opaque, as for any capability error', async () => {
    const events: string[] = [];
    const { client, close } = await createTestMcpServer({
      capabilities: [makeWriteTool(events)],
      auth,
      beforeToolCall: () => {
        throw new PlumbusError('forbidden', 'secret reason', { reason: 'audit-closed' });
      },
    });
    try {
      const result = await client.callTool({ name: 'record_thing', arguments: { note: 'x' } });
      expect(result.isError).toBe(true);
      expect(parseText(result)).toEqual({
        code: 'forbidden',
        message: 'Access denied',
        metadata: { reason: 'audit-closed' },
      });
      expect(events).toEqual([]);
    } finally {
      await close();
    }
  });

  it('masks a non-Plumbus error as internal without leaking its message', async () => {
    const events: string[] = [];
    const { client, close } = await createTestMcpServer({
      capabilities: [makeWriteTool(events)],
      auth,
      beforeToolCall: async () => {
        throw new Error('db password=hunter2 rejected');
      },
    });
    try {
      const result = await client.callTool({ name: 'record_thing', arguments: { note: 'x' } });
      expect(result.isError).toBe(true);
      const body = parseText(result);
      expect(body).toMatchObject({ code: 'internal', message: 'An internal error occurred' });
      expect(JSON.stringify(result)).not.toContain('hunter2');
      expect(events).toEqual([]);
    } finally {
      await close();
    }
  });

  it('reports the refusal to onMcpToolCall and onCapabilityError', async () => {
    const calls: McpToolCallInfo[] = [];
    const errors: Array<{ capabilityName: string; errorCode: string }> = [];
    const { client, close } = await createTestMcpServer({
      capabilities: [makeWriteTool([])],
      auth,
      beforeToolCall: () => {
        throw new PlumbusError('conflict', 'busy');
      },
      onMcpToolCall: (info) => {
        calls.push(info);
      },
      onCapabilityError: (info) => {
        errors.push({ capabilityName: info.capabilityName, errorCode: info.errorCode });
      },
    });
    try {
      await client.callTool({ name: 'record_thing', arguments: { note: 'x' } });
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        capabilityName: 'audit.recordThing',
        status: 'error',
        errorCode: 'conflict',
        userId: 'u1',
        tenantId: 't1',
        provider: 'mcp',
      });
      await new Promise((r) => setTimeout(r, 0));
      expect(errors).toEqual([{ capabilityName: 'audit.recordThing', errorCode: 'conflict' }]);
    } finally {
      await close();
    }
  });

  it('is not called for calls refused earlier (access, availability, input size)', async () => {
    const seen: string[] = [];
    const adminOnly = defineCapability({
      name: 'adminOnly',
      domain: 'audit',
      description: 'Admin-only tool',
      kind: 'query',
      exposeAs: ['mcp'],
      access: { roles: ['admin'] },
      input: z.object({}),
      output: z.object({ ok: z.boolean() }),
      effects: { data: [], events: [], external: [], ai: false },
      handler: async () => ({ ok: true }),
    });
    const offline = defineCapability({
      name: 'offline',
      domain: 'audit',
      description: 'Unavailable tool',
      kind: 'query',
      exposeAs: ['mcp'],
      access: { roles: ['user'] },
      input: z.object({}),
      output: z.object({ ok: z.boolean() }),
      effects: { data: [], events: [], external: [], ai: false },
      handler: async () => ({ ok: true }),
    });
    const { client, close } = await createTestMcpServer({
      capabilities: [adminOnly, offline, makeWriteTool([])],
      auth,
      isToolAvailable: (cap) => cap.name !== 'offline',
      maxToolInputElements: 3,
      beforeToolCall: (info) => {
        seen.push(info.capabilityName);
      },
    });
    try {
      const denied = await client.callTool({ name: 'audit.adminOnly', arguments: {} });
      expect(parseText(denied)).toMatchObject({ code: 'not_found' });
      const hidden = await client.callTool({ name: 'audit.offline', arguments: {} });
      expect(parseText(hidden)).toMatchObject({ code: 'not_found' });
      await expect(
        client.callTool({ name: 'record_thing', arguments: { note: 'x', a: [1, 2, 3, 4] } }),
      ).rejects.toThrow();
      expect(seen).toEqual([]);
    } finally {
      await close();
    }
  });

  it('gates the kind:job task path: a refusal creates no task and runs no handler', async () => {
    const events: string[] = [];
    const seen: McpBeforeToolCallInfo[] = [];
    const { client, close } = await createTestMcpServer({
      capabilities: [makeJobTool(events)],
      entities: [mcpTaskEntity],
      auth,
      beforeToolCall: (info) => {
        seen.push(info);
        throw new PlumbusError('conflict', 'audit unavailable');
      },
    });
    try {
      const result = await client.callTool({
        name: 'audit.longJob',
        arguments: {},
        _meta: { taskMetadata: {} },
      } as never);
      expect(result.isError).toBe(true);
      expect((result as { task?: unknown }).task).toBeUndefined();
      expect(parseText(result)).toMatchObject({ code: 'conflict' });
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({ capabilityName: 'audit.longJob', kind: 'job', task: true });

      await new Promise((r) => setTimeout(r, 20));
      expect(events).toEqual([]);
      const listed = await client.request(
        { method: 'tasks/list', params: {} },
        ListTasksResultSchema,
      );
      expect(listed.tasks).toEqual([]);
    } finally {
      await close();
    }
  });

  it('runs before the task is created when it allows the task path', async () => {
    const events: string[] = [];
    let tasksAtHook: number | undefined;
    let client: Client | undefined;
    const server = await createTestMcpServer({
      capabilities: [makeJobTool(events)],
      entities: [mcpTaskEntity],
      auth,
      beforeToolCall: async () => {
        // The task row must not exist yet when the hook runs.
        const listed = await client?.request(
          { method: 'tasks/list', params: {} },
          ListTasksResultSchema,
        );
        tasksAtHook = listed?.tasks.length;
        events.push('before');
      },
    });
    client = server.client;
    try {
      const created = (await client.callTool({
        name: 'audit.longJob',
        arguments: {},
        _meta: { taskMetadata: {} },
      } as never)) as unknown as { task: { taskId: string } };
      expect(tasksAtHook).toBe(0);
      let status = 'working';
      for (let i = 0; i < 30 && status === 'working'; i++) {
        const got = await client.request(
          { method: 'tasks/get', params: { taskId: created.task.taskId } },
          GetTaskResultSchema,
        );
        status = got.status;
        if (status === 'working') await new Promise((r) => setTimeout(r, 10));
      }
      expect(status).toBe('completed');
      expect(events).toEqual(['before', 'handler']);
    } finally {
      await server.close();
    }
  });

  it('runs inside the dependency lease and still releases it after a refusal', async () => {
    const events: string[] = [];
    const registry = new CapabilityRegistry();
    registry.register(makeWriteTool(events));
    const buildDeps = (a: AuthContext): ContextDependencies => {
      const t = createTestContext({ auth: a });
      return {
        auth: a,
        data: t.data,
        events: t.events,
        flows: t.flows,
        ai: t.ai,
        audit: t.audit,
        logger: t.logger,
        time: t.time,
        config: t.config,
      };
    };
    const config: McpServerConfig = {
      registry,
      db: {} as McpServerConfig['db'],
      authAdapter: {
        authenticate: async () => ({
          userId: 'u1',
          sessionId: 'sess-1',
          roles: ['user'],
          scopes: [],
          provider: 'mcp',
        }),
      },
      createDependencies: buildDeps,
      resolveDependencies: async (a) => {
        events.push('resolve');
        return {
          dependencies: buildDeps({ ...a, tenantId: 't1' }),
          db: config.db,
          release: () => {
            events.push('release');
          },
        };
      },
      beforeToolCall: async (info) => {
        await new Promise((r) => setTimeout(r, 5));
        events.push(`before:${info.sessionId}:${info.tenantId}`);
        throw new Error('ledger down');
      },
      onMcpToolCall: async (info) => {
        events.push(`metrics:${info.status}:${info.errorCode}`);
      },
    };
    const server = createMcpServer(config);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'mem-client', version: '1.0.0' });
    await client.connect(clientTransport);
    try {
      const result = await client.callTool({ name: 'record_thing', arguments: { note: 'x' } });
      expect(result.isError).toBe(true);
      expect(parseText(result)).toMatchObject({ code: 'internal' });
      expect(events).toEqual(['resolve', 'before:sess-1:t1', 'metrics:error:internal', 'release']);
    } finally {
      await client.close();
    }
  });
});
