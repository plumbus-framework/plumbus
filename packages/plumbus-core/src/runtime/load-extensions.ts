import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { DecisionDefinition } from '@plumbus/ai-decision/types';
import type { ServerExtensions } from './bootstrap.js';

/** Load optional hooks from app/server.ts or app/server.js. */
export async function loadServerExtensions(
  cwd = process.cwd(),
  definitions: readonly DecisionDefinition[] = [],
): Promise<ServerExtensions> {
  let targetPath: string | undefined;
  for (const ext of ['app/server.ts', 'app/server.js']) {
    const candidate = path.resolve(cwd, ext);
    // lstat, not exists: a link whose target is gone is a file that cannot be loaded, not an app without one.
    if (fs.lstatSync(candidate, { throwIfNoEntry: false })) {
      targetPath = candidate;
      break;
    }
  }

  let unregisterTsx: (() => void) | undefined;
  if (targetPath?.endsWith('.ts')) {
    try {
      const req = createRequire(import.meta.url);
      const tsxPath = req.resolve('tsx/esm/api');
      const tsx = await import(pathToFileURL(tsxPath).href);
      unregisterTsx = tsx.register();
    } catch {
      // tsx not available
    }
  }

  const extensions: ServerExtensions = {};
  for (const extPath of targetPath ? [targetPath] : []) {
    try {
      const mod = await import(pathToFileURL(extPath).href);
      extensions.onRoutesRegistered = mod.onRoutesRegistered ?? mod.default?.onRoutesRegistered;
      extensions.resolveAiOverrides = mod.resolveAiOverrides ?? mod.default?.resolveAiOverrides;
      extensions.onCapabilityError = mod.onCapabilityError ?? mod.default?.onCapabilityError;
      extensions.onProcessError = mod.onProcessError ?? mod.default?.onProcessError;
      const classifyProcessError = mod.classifyProcessError ?? mod.default?.classifyProcessError;
      if (typeof classifyProcessError === 'function') {
        extensions.classifyProcessError = classifyProcessError;
      }
      extensions.decisions = mod.decisions ?? mod.default?.decisions;
      extensions.onAICostRecorded = mod.onAICostRecorded ?? mod.default?.onAICostRecorded;
      const onAuditWriteFailure = mod.onAuditWriteFailure ?? mod.default?.onAuditWriteFailure;
      if (typeof onAuditWriteFailure === 'function') {
        extensions.onAuditWriteFailure = onAuditWriteFailure;
      }
      extensions.aiProviderConcurrency =
        mod.aiProviderConcurrency ?? mod.default?.aiProviderConcurrency;
      extensions.resolveAIProviderHeaders =
        mod.resolveAIProviderHeaders ?? mod.default?.resolveAIProviderHeaders;
      extensions.onTelemetrySpan = mod.onTelemetrySpan ?? mod.default?.onTelemetrySpan;
      extensions.onAIProviderSpan = mod.onAIProviderSpan ?? mod.default?.onAIProviderSpan;
      extensions.enableStrictStructuredOutputs =
        mod.enableStrictStructuredOutputs ?? mod.default?.enableStrictStructuredOutputs;
      extensions.onEventDeadLetter = mod.onEventDeadLetter ?? mod.default?.onEventDeadLetter;
      extensions.onFlowError = mod.onFlowError ?? mod.default?.onFlowError;
      // The app's flow access check (`export const authorizeFlowAccess`), for the server and
      // the worker pool alike.
      const authorizeFlowAccess = mod.authorizeFlowAccess ?? mod.default?.authorizeFlowAccess;
      if (typeof authorizeFlowAccess === 'function') {
        extensions.authorizeFlowAccess = authorizeFlowAccess;
      }
      const pumpEventOutbox = mod.pumpEventOutbox ?? mod.default?.pumpEventOutbox;
      if (typeof pumpEventOutbox === 'function' || typeof pumpEventOutbox === 'boolean') {
        extensions.pumpEventOutbox = pumpEventOutbox;
      }
      const onFlowDefinitionUnavailable =
        mod.onFlowDefinitionUnavailable ?? mod.default?.onFlowDefinitionUnavailable;
      if (typeof onFlowDefinitionUnavailable === 'function') {
        extensions.onFlowDefinitionUnavailable = onFlowDefinitionUnavailable;
      }
      extensions.credentials = mod.credentials ?? mod.default?.credentials;
      const schedulePlanes = mod.schedulePlanes ?? mod.default?.schedulePlanes;
      if (
        schedulePlanes &&
        typeof schedulePlanes.resolver?.resolve === 'function' &&
        typeof schedulePlanes.listTenantRefs === 'function'
      ) {
        extensions.schedulePlanes = schedulePlanes;
      }
      const bodyLimit = mod.bodyLimit ?? mod.default?.bodyLimit;
      if (typeof bodyLimit === 'number' && Number.isFinite(bodyLimit) && bodyLimit > 0) {
        extensions.bodyLimit = bodyLimit;
      }
      // Opt-in request ids on answers (`export const requestIds = { expose: true }`).
      const requestIds = mod.requestIds ?? mod.default?.requestIds;
      if (requestIds !== null && typeof requestIds === 'object' && requestIds.expose === true) {
        extensions.requestIds = { expose: true };
      }
      // Opt-in refusal of action/job capabilities served as GET (`export const rejectActionsOverGet = true`).
      const rejectActionsOverGet = mod.rejectActionsOverGet ?? mod.default?.rejectActionsOverGet;
      if (rejectActionsOverGet === true) {
        extensions.rejectActionsOverGet = true;
      }
      // Per-unit data-plane resolution for the whole runtime (`export const dataPlaneResolver`):
      // the worker pool resolves each claimed unit's plane and places flows on it; the server
      // places the flows requests start and, under `requestDataPlane: 'resolved'`, resolves
      // every request's repositories too.
      const dataPlaneResolver = mod.dataPlaneResolver ?? mod.default?.dataPlaneResolver;
      if (dataPlaneResolver && typeof dataPlaneResolver.resolve === 'function') {
        extensions.dataPlaneResolver = dataPlaneResolver;
      }
      const listTenantRefs = mod.listTenantRefs ?? mod.default?.listTenantRefs;
      if (typeof listTenantRefs === 'function') {
        extensions.listTenantRefs = listTenantRefs;
      }
      const untenantedDataPlane = mod.untenantedDataPlane ?? mod.default?.untenantedDataPlane;
      if (untenantedDataPlane === 'refuse' || untenantedDataPlane === 'control-plane') {
        extensions.untenantedDataPlane = untenantedDataPlane;
      }
      const resolveTenantRef = mod.resolveTenantRef ?? mod.default?.resolveTenantRef;
      if (typeof resolveTenantRef === 'function') {
        extensions.resolveTenantRef = resolveTenantRef;
      }
      const requestDataPlane = mod.requestDataPlane ?? mod.default?.requestDataPlane;
      if (requestDataPlane === 'resolved' || requestDataPlane === 'control-plane') {
        extensions.requestDataPlane = requestDataPlane;
      }
      extensions.mcpServer = mod.mcpServer ?? mod.default?.mcpServer;
      extensions.aiSpendLimiter = mod.aiSpendLimiter ?? mod.default?.aiSpendLimiter;
      const authenticationRuntime = mod.authenticationRuntime ?? mod.default?.authenticationRuntime;
      if (authenticationRuntime !== undefined) {
        extensions.authenticationRuntime = authenticationRuntime;
      }
      const workerDataPlane = mod.workerDataPlane ?? mod.default?.workerDataPlane;
      if (workerDataPlane === 'resolved' || workerDataPlane === 'control-plane') {
        extensions.workerDataPlane = workerDataPlane;
      }
      const idempotencyStore = mod.idempotencyStore ?? mod.default?.idempotencyStore;
      if (
        typeof idempotencyStore === 'function' ||
        (idempotencyStore &&
          typeof idempotencyStore.claim === 'function' &&
          typeof idempotencyStore.complete === 'function' &&
          typeof idempotencyStore.abort === 'function')
      ) {
        extensions.idempotencyStore = idempotencyStore;
      }
      const onBoot = mod.onBoot ?? mod.default?.onBoot;
      if (typeof onBoot === 'function') {
        extensions.onBoot = onBoot;
      }
      const onShutdown = mod.onShutdown ?? mod.default?.onShutdown;
      if (typeof onShutdown === 'function') {
        extensions.onShutdown = onShutdown;
      }
      const frameworkRetention = mod.frameworkRetention ?? mod.default?.frameworkRetention;
      if (
        frameworkRetention === true ||
        (frameworkRetention !== null && typeof frameworkRetention === 'object')
      ) {
        extensions.frameworkRetention = frameworkRetention;
      }
      const frameworkSchema = mod.frameworkSchema ?? mod.default?.frameworkSchema;
      if (typeof frameworkSchema === 'string' && frameworkSchema.trim() !== '') {
        extensions.frameworkSchema = frameworkSchema;
      }
    } catch (error) {
      // Without this file's hooks the app would run without its access checks, data planes and AI limits.
      unregisterTsx?.();
      throw new Error(
        `${path.relative(cwd, extPath).split(path.sep).join('/')} could not be loaded: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
    break;
  }

  if (extensions.decisions) {
    extensions.decisions = {
      ...extensions.decisions,
      definitions: [...(extensions.decisions.definitions ?? []), ...definitions],
    };
  }

  unregisterTsx?.();
  return extensions;
}
