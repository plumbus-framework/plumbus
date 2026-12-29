import type { AuthContext, ContextDependencies } from '@plumbus/core';
import { createTestContext } from '@plumbus/core/testing';
import type { McpServerConfig } from '../types.js';

export function dependenciesFor(
  ctx: ReturnType<typeof createTestContext>,
  auth = ctx.auth,
): ContextDependencies {
  const { data, events, flows, audit, logger, time, config, translations } = ctx;
  return { auth, data, events, flows, audit, logger, time, config, translations };
}

export function freshDependencies(auth: AuthContext): ContextDependencies {
  return dependenciesFor(createTestContext({ auth }));
}

export function queuedJobDb(): McpServerConfig['db'] {
  return {
    insert: () => ({ values: () => ({ returning: async () => [{ id: 'job-1' }] }) }),
    update: () => ({ set: () => ({ where: async () => [] }) }),
  } as unknown as McpServerConfig['db'];
}
