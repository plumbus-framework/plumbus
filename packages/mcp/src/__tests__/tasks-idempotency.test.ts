import { GetTaskResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { defineCapability } from '@plumbus/core';
import { z } from '@plumbus/core/zod';
import { describe, expect, it } from 'vitest';
import { mcpTaskEntity } from '../tasks/mcp-task-entity.js';
import { createTestMcpServer } from '../testing/create-test-mcp-server.js';

const auth = { userId: 'u1', roles: ['user'], scopes: [], provider: 'mcp' as const };

function keyedReport(runs: { count: number }) {
  return defineCapability({
    name: 'keyedReport',
    kind: 'job',
    domain: 'reports',
    description: 'A job with an idempotency policy (test fixture)',
    input: z.object({ items: z.number() }),
    output: z.object({ processed: z.number() }),
    access: { roles: ['user'] },
    effects: { data: [], events: [], external: [], ai: false },
    idempotency: { mode: 'required' },
    exposeAs: ['mcp'],
    mcp: { description: 'Keyed report' },
    async handler(_ctx, input) {
      runs.count += 1;
      return { processed: input.items };
    },
  });
}

function startTask(client: any, items: number, key?: string) {
  return client.callTool({
    name: 'reports.keyedReport',
    arguments: { items, ...(key !== undefined ? { idempotencyKey: key } : {}) },
    _meta: { taskMetadata: {} },
  } as any) as Promise<any>;
}

async function waitForTerminal(client: any, taskId: string): Promise<string> {
  let status = 'working';
  for (let i = 0; i < 50 && status === 'working'; i++) {
    const got = await client.request(
      { method: 'tasks/get', params: { taskId } },
      GetTaskResultSchema,
    );
    status = got.status;
    if (status === 'working') await new Promise((r) => setTimeout(r, 10));
  }
  return status;
}

const errorCode = (res: any): string | undefined =>
  res.isError === true ? JSON.parse(res.content[0].text).code : undefined;

describe('MCP task path — idempotency keys', () => {
  it('creates the task once and returns the same task for a retry with the same key', async () => {
    const runs = { count: 0 };
    const { client, close } = await createTestMcpServer({
      capabilities: [keyedReport(runs)],
      entities: [mcpTaskEntity],
      auth,
    });
    try {
      const first = await startTask(client, 3, 'op-1');
      const taskId: string = first.task.taskId;
      expect(await waitForTerminal(client, taskId)).toBe('completed');

      const retry = await startTask(client, 3, 'op-1');
      expect(retry.task.taskId).toBe(taskId);
      // The replay reports the task's current status, not the status it was created with.
      expect(retry.task.status).toBe('completed');
      expect(runs.count).toBe(1);
    } finally {
      await close();
    }
  });

  it('creates a separate task for a different key', async () => {
    const runs = { count: 0 };
    const { client, close } = await createTestMcpServer({
      capabilities: [keyedReport(runs)],
      entities: [mcpTaskEntity],
      auth,
    });
    try {
      const first = await startTask(client, 1, 'op-1');
      const second = await startTask(client, 1, 'op-2');
      expect(second.task.taskId).not.toBe(first.task.taskId);
      await waitForTerminal(client, first.task.taskId);
      await waitForTerminal(client, second.task.taskId);
      expect(runs.count).toBe(2);
    } finally {
      await close();
    }
  });

  it('refuses the same key with different input and starts nothing', async () => {
    const runs = { count: 0 };
    const { client, close } = await createTestMcpServer({
      capabilities: [keyedReport(runs)],
      entities: [mcpTaskEntity],
      auth,
    });
    try {
      const first = await startTask(client, 1, 'op-1');
      await waitForTerminal(client, first.task.taskId);
      const reused = await startTask(client, 2, 'op-1');
      expect(errorCode(reused)).toBe('idempotency_conflict');
      expect(runs.count).toBe(1);
    } finally {
      await close();
    }
  });

  it('still refuses a call without a key when the policy requires one', async () => {
    const runs = { count: 0 };
    const { client, close } = await createTestMcpServer({
      capabilities: [keyedReport(runs)],
      entities: [mcpTaskEntity],
      auth,
    });
    try {
      const res = await startTask(client, 1);
      expect(errorCode(res)).toBe('validation');
      expect(runs.count).toBe(0);
    } finally {
      await close();
    }
  });

  describe('queued through jobQueue', () => {
    function queued(failFirst: boolean) {
      const published: unknown[] = [];
      let failures = failFirst ? 1 : 0;
      const jobQueue = {
        async publish(envelope: unknown) {
          if (failures > 0) {
            failures -= 1;
            throw new Error('queue down');
          }
          published.push(envelope);
        },
        subscribe() {
          return () => {};
        },
        async close() {},
      };
      const fakeDb = {
        insert: () => ({ values: () => ({ returning: async () => [{ id: 'job-1' }] }) }),
        update: () => ({ set: () => ({ where: async () => [] }) }),
      };
      return { published, jobQueue, fakeDb };
    }

    it('publishes the job once for a retry with the same key and returns the same task', async () => {
      const { published, jobQueue, fakeDb } = queued(false);
      const { client, close } = await createTestMcpServer({
        capabilities: [keyedReport({ count: 0 })],
        entities: [mcpTaskEntity],
        auth,
        jobQueue: jobQueue as any,
        db: fakeDb as any,
      });
      try {
        const first = await startTask(client, 2, 'op-1');
        const retry = await startTask(client, 2, 'op-1');
        expect(first.isError).not.toBe(true);
        expect(JSON.parse(retry.content[0].text).taskId).toBe(
          JSON.parse(first.content[0].text).taskId,
        );
        expect(published).toHaveLength(1);
      } finally {
        await close();
      }
    });

    it('releases the key when dispatch fails, so a retry queues the job', async () => {
      const { published, jobQueue, fakeDb } = queued(true);
      const { client, close } = await createTestMcpServer({
        capabilities: [keyedReport({ count: 0 })],
        entities: [mcpTaskEntity],
        auth,
        jobQueue: jobQueue as any,
        db: fakeDb as any,
      });
      try {
        const failed = await startTask(client, 2, 'op-1');
        expect(errorCode(failed)).toBe('dispatch_failed');
        const retry = await startTask(client, 2, 'op-1');
        expect(retry.isError).not.toBe(true);
        expect(published).toHaveLength(1);
      } finally {
        await close();
      }
    });
  });
});
