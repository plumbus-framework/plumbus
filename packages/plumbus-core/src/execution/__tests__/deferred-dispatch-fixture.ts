import { vi } from 'vitest';
import { z } from 'zod';
import type { CapabilityContract } from '../../types/capability.js';
import type { ContextDependencies } from '../../types/context.js';
import { executeCapability } from '../capability-executor.js';
import { createExecutionContext } from '../context-factory.js';

export function runDeferredAction(
  outputField: 'flowId' | 'jobId',
  services: Pick<ContextDependencies, 'flows' | 'jobs'>,
  handler: CapabilityContract['handler'],
) {
  const cap: CapabilityContract = {
    name: outputField === 'flowId' ? 'orders.startChild' : 'orders.enqueueChild',
    kind: 'action',
    domain: 'orders',
    input: z.object({}),
    output: z.object({ [outputField]: z.string() }),
    effects: { data: [], events: [], external: [], ai: false },
    access: { roles: ['admin'] },
    handler,
  };
  const ctx = createExecutionContext({
    audit: { record: vi.fn() },
    auth: { userId: 'u1', roles: ['admin'], scopes: [], provider: 'test', tenantId: 't1' },
    data: {},
    ...services,
    async withTransaction(fn) {
      const deferred: Array<() => Promise<void>> = [];
      const result = await fn({
        data: {},
        events: { emit: vi.fn(), emitMany: vi.fn() },
        deferred,
      });
      for (const callback of deferred) await callback();
      return result;
    },
  });
  return executeCapability(cap, ctx, {});
}
