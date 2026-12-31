import type { ExecutionContext, RouteGeneratorConfig } from '@plumbus/core';

export function routeConfig(ctx: ExecutionContext, data = () => ctx.data): RouteGeneratorConfig {
  return {
    // The chat routes use the context repositories and never query Drizzle directly.
    db: {} as RouteGeneratorConfig['db'],
    authAdapter: { authenticate: async () => ctx.auth },
    createDependencies: () => ({ ...ctx, data: data() }),
  };
}
