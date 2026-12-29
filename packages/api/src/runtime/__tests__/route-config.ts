import type { RouteGeneratorConfig } from '@plumbus/core';
import { mockAI, mockAudit, mockEvents, mockFlows, mockLogger } from '@plumbus/core/testing';

export function testRouteConfig(
  authenticate: RouteGeneratorConfig['authAdapter']['authenticate'],
  audit?: ReturnType<typeof mockAudit>,
): RouteGeneratorConfig {
  return {
    db: {} as RouteGeneratorConfig['db'],
    authAdapter: { authenticate },
    createDependencies: (auth) => ({
      auth,
      data: {} as never,
      events: mockEvents(),
      flows: mockFlows(),
      ai: mockAI(),
      audit: audit ?? mockAudit(),
      logger: mockLogger(),
      config: {},
    }),
  };
}
