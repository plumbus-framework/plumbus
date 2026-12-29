import type { z } from 'zod';
import { isProviderAPIError } from '../ai/provider.js';
import { isPlumbusError, isWorkerAbandonment } from '../errors/index.js';
import { createDeferredJobDispatchService } from '../jobs/deferred-job-dispatch-service.js';
import type { CapabilityContract } from '../types/capability.js';
import type { ExecutionContext, TransactionScope } from '../types/context.js';
import type { PlumbusErrorLike } from '../types/errors.js';
import { evaluateAccess } from './authorization.js';
import { getCanonicalCapabilityName } from './canonical-name.js';
import {
  type CapabilityInvocationRuntime,
  createCapabilityInvokeService,
  createUnavailableCapabilityService,
  stripHandlerRuntime,
} from './capability-invocation.js';
import { createDeferredFlowService } from './deferred-flow-service.js';
import {
  CapabilityOutputValidationError,
  isTransactional,
  shouldUseTransactionalOutbox,
} from './transactional-outbox.js';

export interface ExecutionResult<T = unknown> {
  success: true;
  data: T;
}

export interface ExecutionFailure {
  success: false;
  error: PlumbusErrorLike;
}

export type CapabilityResult<T = unknown> = ExecutionResult<T> | ExecutionFailure;

/** A shared reference must be parsed again, never treated as prevalidated input. */
type InputValidation =
  | { status: 'valid'; capability: unknown; input: unknown }
  | { status: 'invalid'; capability: unknown; issues: z.ZodIssue[] }
  | { status: 'revalidate'; capability: unknown; verify?: (input: unknown) => void };

const inputValidations = new WeakMap<ExecuteCapabilityOptions, InputValidation>();

/**
 * @internal Pass a detached value, validation failure or boundary check from runIdempotent.
 * Only the intended capability can consume it, once. Authorization always runs for valid input.
 */
export function attachInputValidation<T extends ExecuteCapabilityOptions>(
  options: T,
  entry: InputValidation,
): T {
  inputValidations.set(options, entry);
  return options;
}

function consumeInputValidation(
  options: ExecuteCapabilityOptions | undefined,
  capability: unknown,
): InputValidation | undefined {
  if (options === undefined) return undefined;
  const entry = inputValidations.get(options);
  inputValidations.delete(options);
  return entry?.capability === capability ? entry : undefined;
}

/** Options of {@link executeCapability}. */
export interface ExecuteCapabilityOptions {
  /**
   * Runs inside the capability's own transaction, after its output was validated and before
   * the commit; throwing rolls the transaction back. Not called when the capability runs
   * without a transaction, or inside its caller's.
   */
  beforeCommit?: (scope: TransactionScope, output: unknown) => Promise<void>;
}

function buildHandlerContext(
  ctx: ExecutionContext,
  capability: CapabilityContract,
  invocationRuntime: CapabilityInvocationRuntime | undefined,
  scope?: TransactionScope,
): ExecutionContext {
  const handlerRuntime = stripHandlerRuntime(ctx.__runtime, {
    preserveCapabilityRuntime: getCanonicalCapabilityName(capability) === 'chat.chatConfirmAction',
  });
  const deferred = scope?.deferred;
  const flows =
    scope && deferred && ctx.flows ? createDeferredFlowService(ctx.flows, deferred) : ctx.flows;
  const jobs =
    scope && deferred && ctx.jobs
      ? scope.db && ctx.jobs.inTransaction
        ? ctx.jobs.inTransaction(scope.db, deferred)
        : createDeferredJobDispatchService(ctx.jobs, deferred)
      : ctx.jobs;
  const handlerCtx: ExecutionContext = {
    ...ctx,
    ...(scope ? { data: scope.data, events: scope.events } : {}),
    ...(flows ? { flows } : {}),
    ...(jobs ? { jobs } : {}),
    capabilities: createUnavailableCapabilityService(ctx),
    __runtime: {
      ...handlerRuntime,
      ...(scope ? { transactionScope: scope } : {}),
      deferredPostCommit: scope?.deferred ?? ctx.__runtime?.deferredPostCommit,
      deferredRollback: scope?.rollback ?? ctx.__runtime?.deferredRollback,
      withTransaction: scope ? undefined : ctx.__runtime?.withTransaction,
    },
  };
  handlerCtx.capabilities = invocationRuntime
    ? createCapabilityInvokeService(
        capability as unknown as CapabilityContract<z.ZodTypeAny, z.ZodTypeAny>,
        handlerCtx,
        invocationRuntime,
        ctx,
      )
    : createUnavailableCapabilityService(handlerCtx);
  return handlerCtx;
}

async function runHandlerWithOutputValidation<
  TInput extends z.ZodTypeAny,
  TOutput extends z.ZodTypeAny,
>(
  capability: CapabilityContract<TInput, TOutput>,
  handlerCtx: ExecutionContext,
  input: z.infer<TInput>,
): Promise<z.infer<TOutput>> {
  const rawOutput = await capability.handler(handlerCtx, input);
  const outputResult = capability.output.safeParse(rawOutput);
  if (!outputResult.success) {
    throw new CapabilityOutputValidationError(outputResult.error.issues);
  }
  return outputResult.data as z.infer<TOutput>;
}

async function handleExecutionError<TOutput extends z.ZodTypeAny>(
  err: unknown,
  ctx: ExecutionContext,
  capability: CapabilityContract<z.ZodTypeAny, TOutput>,
  canonicalName: string,
): Promise<CapabilityResult<z.infer<TOutput>>> {
  if (err instanceof CapabilityOutputValidationError) {
    const error = ctx.errors.internal('Invalid output from capability', {
      capability: canonicalName,
      issues: err.issues,
    });
    ctx.logger.error(`Capability "${canonicalName}" returned invalid output`, {
      issues: err.issues,
    });
    await recordAudit(ctx, capability, canonicalName, 'failure', { error });
    return { success: false, error };
  }

  if (isPlumbusError(err)) {
    await recordAudit(ctx, capability, canonicalName, 'failure', { error: err });
    return { success: false, error: err };
  }

  if (isProviderAPIError(err) && err.retryable) {
    const statusCode = err.statusCode === 429 ? 503 : (err.statusCode ?? 503);
    const error = ctx.errors.internal(
      'AI provider temporarily unavailable. Please try again in a moment.',
      {
        capability: canonicalName,
        message: err.message,
        provider: err.providerName,
        retryAttempts: err.attempts,
        retryable: true,
        upstreamStatusCode: err.statusCode,
        httpStatus: statusCode,
      },
    );
    ctx.logger.error(`Capability "${canonicalName}" failed due to transient AI provider error`, {
      error: err.message,
      provider: err.providerName,
      upstreamStatusCode: err.statusCode,
      attempts: err.attempts,
    });
    await recordAudit(ctx, capability, canonicalName, 'failure', { error });
    return { success: false, error };
  }

  const causeMessage =
    err instanceof Error && err.cause instanceof Error ? err.cause.message : undefined;
  const errorMessage = causeMessage
    ? `${causeMessage} — ${err instanceof Error ? err.message : String(err)}`
    : err instanceof Error
      ? err.message
      : String(err);
  const error = ctx.errors.internal('Capability execution failed', {
    capability: canonicalName,
    message: errorMessage,
  });
  ctx.logger.error(`Capability "${canonicalName}" threw an error`, {
    error: errorMessage,
  });
  await recordAudit(ctx, capability, canonicalName, 'failure', { error });
  return { success: false, error };
}

/**
 * Execute a capability through the full pipeline:
 * 1. Validate input
 * 2. Evaluate access policy
 * 3. Execute handler (with scoped ctx.capabilities)
 * 4. Validate output
 * 5. Record audit
 */
export async function executeCapability<TInput extends z.ZodTypeAny, TOutput extends z.ZodTypeAny>(
  capability: CapabilityContract<TInput, TOutput>,
  ctx: ExecutionContext,
  rawInput: unknown,
  options?: ExecuteCapabilityOptions,
): Promise<CapabilityResult<z.infer<TOutput>>> {
  const canonicalName = getCanonicalCapabilityName(capability);

  // runIdempotent already validated before claiming the key. When the parsed value
  // cannot be detached, wait until transaction setup finishes to parse the raw input again.
  let checked = consumeInputValidation(options, capability);
  if (checked === undefined) {
    const result = capability.input.safeParse(rawInput);
    checked = result.success
      ? { status: 'valid', capability, input: result.data }
      : { status: 'invalid', capability, issues: result.error.issues };
  }
  if (checked.status === 'invalid') {
    const error = ctx.errors.validation('Invalid input', {
      capability: canonicalName,
      issues: checked.issues,
    });
    await recordAudit(ctx, capability, canonicalName, 'failure', { error });
    return { success: false, error };
  }

  // 2. Evaluate access policy (deny-by-default) — always checked before running the handler.
  const authResult = evaluateAccess(capability.access, ctx.auth);
  if (!authResult.allowed) {
    const error = ctx.errors.forbidden(authResult.reason ?? 'Access denied', {
      capability: canonicalName,
    });
    await recordAudit(ctx, capability, canonicalName, 'denied', { error });
    return { success: false, error };
  }

  // 3. Execute handler with scoped capabilities service (invoker not exposed on __runtime)
  const invoker = ctx.__runtime?.invokeCapability;
  const resolveCapability = ctx.__runtime?.resolveCapability;
  const emitScope = ctx.__runtime?.invocationEmitScope;
  const invocationRuntime: CapabilityInvocationRuntime | undefined =
    invoker && resolveCapability
      ? { invoker: invoker as CapabilityInvocationRuntime['invoker'], resolveCapability, emitScope }
      : undefined;

  if (emitScope) {
    emitScope.executingCapability = canonicalName;
  }

  const anyCap = capability as unknown as CapabilityContract<z.ZodTypeAny, z.ZodTypeAny>;

  const inputAtHandler = (): unknown => {
    if (checked.status === 'valid') return checked.input;
    const result = capability.input.safeParse(rawInput);
    if (!result.success) {
      throw ctx.errors.validation('Invalid input', {
        capability: canonicalName,
        issues: result.error.issues,
      });
    }
    checked.verify?.(result.data);
    return result.data;
  };

  const useTransactional = shouldUseTransactionalOutbox(anyCap, ctx);
  const existingScope = ctx.__runtime?.transactionScope;
  const withTransaction = ctx.__runtime?.withTransaction;
  const isNestedInTransaction = Boolean(existingScope);

  let validatedOutput: z.infer<TOutput> | undefined;
  const lease = ctx.__runtime?.flowLease;
  /**
   * The worker abandoned this work at shutdown (a flow step or a queue delivery is re-run
   * elsewhere): roll the transaction back — its writes and outbox events — instead of committing
   * alongside the re-run.
   */
  const throwIfAbandoned = (): void => {
    if (ctx.signal?.aborted && isWorkerAbandonment(ctx.signal.reason)) throw ctx.signal.reason;
  };
  const refuseUnfenced = (): never => {
    throw ctx.errors.internal(
      'The flow sets fenceWrites, but this step has no database transaction to check it in',
      { capability: canonicalName, flowId: ctx.flowId },
    );
  };

  try {
    if (useTransactional && existingScope) {
      const handlerCtx = buildHandlerContext(ctx, anyCap, invocationRuntime, existingScope);
      validatedOutput = await runHandlerWithOutputValidation(anyCap, handlerCtx, inputAtHandler());
    } else if (useTransactional && withTransaction) {
      validatedOutput = await withTransaction(async (scope) => {
        if (lease?.enforce && scope.db === undefined) refuseUnfenced();
        const handlerCtx = buildHandlerContext(ctx, anyCap, invocationRuntime, scope);
        const output = await runHandlerWithOutputValidation(anyCap, handlerCtx, inputAtHandler());
        throwIfAbandoned();
        if (scope.rollbackOnly) throw scope.rollbackOnly.reason;
        await options?.beforeCommit?.(scope, output);
        // Last, so that the claim's row is locked only for the commit itself.
        if (scope.db && (lease?.enforce || scope.requireLease)) await lease?.assert(scope.db);
        throwIfAbandoned();
        return output;
      });
    } else {
      if (lease?.enforce && !existingScope && isTransactional(anyCap)) refuseUnfenced();
      const handlerCtx = buildHandlerContext(ctx, anyCap, invocationRuntime);
      validatedOutput = await runHandlerWithOutputValidation(anyCap, handlerCtx, inputAtHandler());
    }
  } catch (err) {
    if (isNestedInTransaction) {
      if (isPlumbusError(err)) {
        await recordAudit(ctx, anyCap, canonicalName, 'failure', { error: err });
      } else if (err instanceof CapabilityOutputValidationError) {
        const error = ctx.errors.internal('Invalid output from capability', {
          capability: canonicalName,
          issues: err.issues,
        });
        await recordAudit(ctx, anyCap, canonicalName, 'failure', { error });
      } else {
        const error = ctx.errors.internal('Capability execution failed', {
          capability: canonicalName,
          message: err instanceof Error ? err.message : String(err),
        });
        await recordAudit(ctx, anyCap, canonicalName, 'failure', { error });
      }
      throw err;
    }
    const failure = await handleExecutionError(err, ctx, anyCap, canonicalName);
    return failure;
  } finally {
    if (emitScope) {
      emitScope.executingCapability = undefined;
    }
  }

  if (isNestedInTransaction && existingScope) {
    const deferred = existingScope.deferred ?? [];
    existingScope.deferred = deferred;
    deferred.push(async () => {
      await recordAudit(ctx, capability, canonicalName, 'success');
    });
  } else if (ctx.__runtime?.deferredPostCommit) {
    // Nested outside shared tx scope (e.g. AI) but still under a parent transaction —
    // defer success audit so a parent rollback does not leave a false success row.
    ctx.__runtime.deferredPostCommit.push(async () => {
      await recordAudit(ctx, capability, canonicalName, 'success');
    });
  } else if (!isNestedInTransaction) {
    await recordAudit(ctx, capability, canonicalName, 'success');
  }

  return { success: true, data: validatedOutput as z.infer<TOutput> };
}

/** @internal Write the capability audit row (shared with executeIdempotent replays). */
export async function recordAudit(
  ctx: ExecutionContext,
  capability: CapabilityContract<any, any>,
  canonicalName: string,
  outcome: 'success' | 'failure' | 'denied',
  metadata?: Record<string, unknown>,
): Promise<void> {
  if (capability.audit?.enabled === false) return;

  const auditEvent = capability.audit?.event ?? `capability.${canonicalName}`;
  const stack = ctx.__runtime?.capabilityStack ?? [];
  const caller = ctx.__runtime?.invocationCaller;
  const correlationId = ctx.__runtime?.correlationId;

  try {
    await ctx.audit.record(auditEvent, {
      capability: canonicalName,
      domain: capability.domain,
      kind: capability.kind,
      actor: ctx.auth.userId,
      tenantId: ctx.auth.tenantId,
      ...(caller ? { caller } : {}),
      ...(stack.length > 0 ? { capabilityStack: stack } : {}),
      ...(correlationId ? { correlationId } : {}),
      ...metadata,
      outcome,
    });
  } catch {
    ctx.logger.error(`Failed to record audit for capability "${canonicalName}"`);
    throw ctx.errors.internal('Audit persistence failed', { capability: canonicalName });
  }
}
