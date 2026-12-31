import type { ExecutionContext, RouteGeneratorConfig } from '@plumbus/core';
import { createExecutionContext, type ContextDependencies } from '@plumbus/core/sdk';

export interface CreateVoiceExecutionContextArgs {
  userId?: string;
  tenantId?: string;
  createDependencies: (auth: {
    userId: string;
    tenantId?: string;
    roles: string[];
    scopes: string[];
    provider: string;
  }) => ContextDependencies;
}

export interface CreateVoiceExecutionContextFromRouteArgs {
  userId: string;
  tenantId?: string;
}

export function createVoiceExecutionContext(
  routeConfig: RouteGeneratorConfig,
  args: CreateVoiceExecutionContextFromRouteArgs,
): ExecutionContext;
export function createVoiceExecutionContext(
  args: CreateVoiceExecutionContextArgs,
): ExecutionContext;
export function createVoiceExecutionContext(
  routeConfigOrArgs: RouteGeneratorConfig | CreateVoiceExecutionContextArgs,
  maybeArgs?: CreateVoiceExecutionContextFromRouteArgs,
): ExecutionContext {
  const identity = maybeArgs ?? (routeConfigOrArgs as CreateVoiceExecutionContextArgs);
  const deps = routeConfigOrArgs.createDependencies({
    userId: maybeArgs ? maybeArgs.userId : (identity.userId ?? 'voice-user'),
    tenantId: identity.tenantId,
    roles: ['user'],
    scopes: [],
    provider: 'voice',
  });

  return createExecutionContext(deps);
}
