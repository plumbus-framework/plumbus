import * as fs from 'node:fs';
import * as path from 'node:path';
import type { DecisionDefinition } from '@plumbus/ai-decision/types';
import { describeDiscoveryFailure, formatDiscoveryFailure } from '../cli/discovery-failure.js';
import { PlumbusError } from '../errors/index.js';
import type { ServerExtensions } from './bootstrap.js';
import { STRICT_DISCOVERY_ENV } from './strict-discovery.js';
import { importModuleWithTsxFallback } from './ts-loader.js';

/** Load optional hooks from app/server.ts or app/server.js. */
export async function loadServerExtensions(
  cwd = process.cwd(),
  definitions: readonly DecisionDefinition[] = [],
): Promise<ServerExtensions> {
  const extensions: ServerExtensions = {};
  for (const ext of ['app/server.ts', 'app/server.js']) {
    const extPath = path.resolve(cwd, ext);
    if (!fs.existsSync(extPath)) continue;
    try {
      const mod = (await importModuleWithTsxFallback(extPath, cwd)) as Record<string, any>;
      extensions.onRoutesRegistered = mod.onRoutesRegistered ?? mod.default?.onRoutesRegistered;
      extensions.resolveAiOverrides = mod.resolveAiOverrides ?? mod.default?.resolveAiOverrides;
      extensions.aiOverridesCacheTtlMs =
        mod.aiOverridesCacheTtlMs ?? mod.default?.aiOverridesCacheTtlMs;
      extensions.onCapabilityError = mod.onCapabilityError ?? mod.default?.onCapabilityError;
      extensions.onProcessError = mod.onProcessError ?? mod.default?.onProcessError;
      extensions.decisions = mod.decisions ?? mod.default?.decisions;
      extensions.onAICostRecorded = mod.onAICostRecorded ?? mod.default?.onAICostRecorded;
      extensions.enableStrictStructuredOutputs =
        mod.enableStrictStructuredOutputs ?? mod.default?.enableStrictStructuredOutputs;
      extensions.onEventDeadLetter = mod.onEventDeadLetter ?? mod.default?.onEventDeadLetter;
      extensions.onFlowError = mod.onFlowError ?? mod.default?.onFlowError;
      extensions.idempotencyStore = mod.idempotencyStore ?? mod.default?.idempotencyStore;
      extensions.aiSpendLimiter = mod.aiSpendLimiter ?? mod.default?.aiSpendLimiter;
      extensions.mcpServer = mod.mcpServer ?? mod.default?.mcpServer;
      const authenticationRuntime = mod.authenticationRuntime ?? mod.default?.authenticationRuntime;
      if (authenticationRuntime !== undefined) {
        extensions.authenticationRuntime = authenticationRuntime;
      }
    } catch (err) {
      const failure = describeDiscoveryFailure('server', ext, err);
      if (process.env[STRICT_DISCOVERY_ENV]?.trim().toLowerCase() === 'true') {
        throw new PlumbusError('validation', `Unable to load ${ext}`, { ...failure });
      }
      // Its hooks, idempotency store and spending limits are missing from here on.
      console.error(`[plumbus] ${formatDiscoveryFailure(failure)}`);
    }
    break;
  }

  if (extensions.decisions) {
    extensions.decisions = {
      ...extensions.decisions,
      definitions: [...(extensions.decisions.definitions ?? []), ...definitions],
    };
  }

  return extensions;
}
