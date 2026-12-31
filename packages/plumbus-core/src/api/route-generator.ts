import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { z } from 'zod';
import type { AuthAdapter } from '../auth/adapter.js';
import type { RequestAuthenticator } from '../auth/http-authentication.js';
import {
  errorToHttpResponse,
  errorToSsePayload,
  GENERIC_INTERNAL_MESSAGE,
  unknownErrorToSsePayload,
} from '../errors/http.js';
import {
  IdempotencyConfigError,
  isPlumbusError,
  PlumbusError,
  UnauthorizedError,
} from '../errors/index.js';
import type { EventQueue } from '../events/queue.js';
import { accessDenialError, evaluateAccess } from '../execution/authorization.js';
import { getCanonicalCapabilityName } from '../execution/canonical-name.js';
import {
  type CapabilityErrorInfo,
  capabilityExecutionDetails,
  fireCapabilityErrorHook,
} from '../execution/capability-error-hook.js';
import {
  authorizeCapability,
  type CapabilityResult,
  executeCapability,
} from '../execution/capability-executor.js';
import type { ContextDependencies } from '../execution/context-factory.js';
import { createExecutionContext } from '../execution/context-factory.js';
import { executeIdempotent } from '../execution/execute-idempotent.js';
import { requiresTransactionalIdempotency } from '../idempotency/index.js';
import { dispatchQueuedJob } from '../jobs/dispatch.js';
import { JobExecutionSource } from '../jobs/schema.js';
import { startTelemetrySpan, validatedTraceparent } from '../observability/index.js';
import { zodInnerType, zodObjectShape, zodTypeName } from '../schema/zod-introspection.js';
import type { CapabilityContract } from '../types/capability.js';
import type { ExecutionContext } from '../types/context.js';
import { ErrorCode } from '../types/enums.js';
import { safeParseBounded } from '../validation/bounded-parse.js';
import { authenticationFailureToHttp, buildAuthenticationRequest } from './authentication-http.js';
import { capabilityHttpMethod } from './exposure.js';
import {
  buildIdempotencyStoreKey,
  createInMemoryIdempotencyStore,
  hashPayload,
  type IdempotencyPrincipal,
  type IdempotencyStore,
  type IdempotencyStoreOptions,
  PayloadTooDeepError,
  parseIdempotencyTtl,
} from './idempotency.js';
import { executeIdempotently } from './idempotent-execution.js';
import {
  REQUEST_ID_HEADER,
  type RequestIdOptions,
  requestIdsFor,
  withRequestId,
} from './request-id.js';
import { isStreamedBody, sendStreamedBody } from './streamed-body.js';
import {
  streamedUpload,
  streamedUploadFieldOf,
  UPLOAD_INPUT_HEADER,
  uploadRequestFields,
} from './streamed-upload.js';

const IDEMPOTENCY_KEY_HEADER = 'Idempotency-Key';

/**
 * Run a capability that demands `idempotency.commit: 'transactional'`: without its key the
 * promise would be broken, so these routes take the key even when `api.idempotency` does not
 * ask for one. The key means the same over `@plumbus/api`, MCP and in-process calls.
 */
async function runTransactional(
  capability: CapabilityContract,
  ctx: ExecutionContext,
  input: unknown,
  request: FastifyRequest,
  storeOptions: Pick<IdempotencyStoreOptions, 'database' | 'plane'>,
): Promise<CapabilityResult<unknown>> {
  const header = capability.api?.idempotency?.header ?? IDEMPOTENCY_KEY_HEADER;
  const sent = request.headers[header.toLowerCase()];
  const key = Array.isArray(sent) ? sent[0] : sent;
  const name = getCanonicalCapabilityName(capability);
  if (key === undefined || key.length === 0) {
    const optional =
      capability.idempotency?.mode === 'optional' && capability.api?.idempotency?.required !== true;
    if (optional && key === undefined) return executeCapability(capability, ctx, input);
    // A caller the capability refuses is answered by the executor, before any header matters.
    if (!evaluateAccess(capability.access, ctx.auth).allowed) {
      return executeCapability(capability, ctx, input);
    }
    return {
      success: false,
      error: ctx.errors.validation(`Missing required header: ${header}`, {
        capability: name,
        reason: 'idempotency-key-required',
      }),
    };
  }
  const store = ctx.__runtime?.idempotencyStore;
  if (store === undefined) {
    return {
      success: false,
      error: new IdempotencyConfigError('No idempotency store is configured', {
        capability: name,
      }),
    };
  }
  const result = await executeIdempotent(capability, ctx, input, { key, store, storeOptions });
  if (result.success && result.replayed) {
    // A stored result is still a disclosure: ask again whether this caller may have it.
    const parsed = safeParseBounded(capability.input, input);
    const authorized = await authorizeCapability(
      capability,
      ctx,
      parsed.success ? parsed.data : input,
    );
    if (!authorized.success) return authorized;
  }
  return result;
}

export interface DependencyOptions {
  /** When true, repositories skip tenant-scope filtering (for cross-tenant admin access) */
  bypassTenantScope?: boolean;
  /** Resolved locale for this request (from cookie / Accept-Language) */
  locale?: string;
}

/**
 * A request's dependencies together with the database they were wired against.
 *
 * The generator needs the database as well as the dependencies because two
 * things happen outside the execution context — queue dispatch for `kind: 'job'`
 * capabilities and the `onCapabilityError` hook — and both must address the same
 * database the capability itself read and wrote. Returning them together makes
 * that impossible to get wrong.
 */
export interface ResolvedRequestDependencies {
  /** Dependencies for this request. */
  dependencies: ContextDependencies;
  /** The database `dependencies` were wired against. */
  db: PostgresJsDatabase;
  /**
   * Called once when the response has ended (sent, failed or aborted): gives back what the
   * resolution holds for the request, such as a data-plane lease.
   */
  release?: () => void;
}

/** Run `release` once, when `reply`'s response ends however it ends. */
function releaseWhenDone(reply: FastifyReply, release: (() => void) | undefined): void {
  if (!release) return;
  let done = false;
  const once = () => {
    if (done) return;
    done = true;
    release();
  };
  const raw = (reply as { raw?: { once?: (event: string, listener: () => void) => void } }).raw;
  // Not a Fastify reply (a test double): nothing tells us when it ends, so give back now
  // rather than hold a plane forever.
  if (typeof raw?.once !== 'function') {
    once();
    return;
  }
  raw.once('finish', once);
  raw.once('close', once);
}

export interface RouteGeneratorConfig {
  /**
   * Live Drizzle database connection used by the server.
   *
   * This is the database every request uses unless `resolveDependencies` is
   * supplied, in which case it is only the fallback for requests that never
   * reach dependency resolution.
   */
  db: PostgresJsDatabase;
  /** Auth adapter for extracting identity from requests */
  authAdapter: AuthAdapter;
  /** Optional request-level authenticator (cookies, CSRF, composite bearer precedence) */
  requestAuthenticator?: RequestAuthenticator;
  /** Factory to build base context dependencies for each request */
  createDependencies: (
    auth: NonNullable<Awaited<ReturnType<AuthAdapter['authenticate']>>>,
    options?: DependencyOptions,
  ) => ContextDependencies;
  /**
   * Optional async alternative to `createDependencies`, used for every request
   * when present and ignored when absent.
   *
   * It exists for deployments that choose the request's database per request
   * rather than per boot — a tenant's data plane resolved from its auth context.
   * Leaving it unset keeps the synchronous `createDependencies` path exactly as
   * it was, with no additional `await` between authentication and execution.
   *
   * Throwing rejects the request: the thrown value is mapped through the normal
   * error-to-HTTP rules (a `PlumbusError` keeps its code and status, anything
   * else becomes a generic 500), so a resolver that refuses an unknown or absent
   * tenant fails closed instead of falling through to another tenant's data.
   */
  resolveDependencies?: (
    auth: NonNullable<Awaited<ReturnType<AuthAdapter['authenticate']>>>,
    options?: DependencyOptions,
  ) => Promise<ResolvedRequestDependencies>;
  /** Optional queue for dispatching async job capabilities */
  jobQueue?: EventQueue;
  /**
   * Where `api.idempotency` claims are kept for the routes this config registers.
   *
   * A capability that declares `api: { idempotency: { required: true, header } }` is served
   * only with that header present; the same key with the same payload replays the stored
   * answer, the same key with a different payload or principal is refused with a conflict,
   * and a failed execution releases the key so the caller may retry. Left unset, every route
   * registered with this config shares one in-memory store — correct within a process and
   * lost on restart; a deployment that needs replay protection across instances supplies a
   * shared store here.
   */
  idempotencyStore?: IdempotencyStore;
  /** Default locale when request headers do not resolve one */
  defaultLocale?: string;
  /** Locales supported by registered translation definitions */
  supportedLocales?: string[];
  /** Called when a capability execution fails */
  onTelemetrySpan?: import('../observability/index.js').TelemetrySpanHook;
  onCapabilityError?: (info: CapabilityErrorInfo) => void | Promise<void>;
  /**
   * Request ids on answers. Off (the default) the answers are what they always were.
   * `{ expose: true }`: every answer carries `x-request-id`, every refusal and error body carries
   * it as `error.requestId`, SSE error events carry it, and the audit `correlationId` and
   * `onCapabilityError`'s `requestId` are the same id. Set from `createServer({ requestIds })`.
   */
  requestIds?: RequestIdOptions;
  /**
   * Opt-in (default `false`): when `true`, SSE streaming routes registered via
   * `registerStreamingRoute()` set `ctx.signal` to a disconnect signal and close
   * the upstream async iterator if the client disconnects mid-stream.
   */
  abortOnDisconnect?: boolean;
  /**
   * What `registerAllRoutes` does with an `action` or `job` capability that declares
   * `api.method: 'GET'`. Cookie CSRF protection covers only POST/PUT/PATCH/DELETE, so a
   * cross-site link or image can trigger such a route with the visitor's session cookie.
   * `false` (the default): the routes are registered and a warning names them. `true`:
   * registration throws a `validation` `PlumbusError` (`reason: 'action-over-get'`) naming them.
   */
  rejectActionsOverGet?: boolean;
}

/**
 * Register Fastify routes for a single capability.
 * HTTP method is derived from capability kind:
 *   query → GET, action → POST, job → POST (async), eventHandler → skipped
 */
/** One in-memory store per route configuration, for deployments that supplied none. */
const defaultIdempotencyStores = new WeakMap<RouteGeneratorConfig, IdempotencyStore>();

function idempotencyStoreOf(config: RouteGeneratorConfig): IdempotencyStore {
  if (config.idempotencyStore) return config.idempotencyStore;
  let store = defaultIdempotencyStores.get(config);
  if (!store) {
    store = createInMemoryIdempotencyStore();
    defaultIdempotencyStores.set(config, store);
  }
  return store;
}

export function registerCapabilityRoute(
  app: FastifyInstance,
  capability: CapabilityContract,
  config: RouteGeneratorConfig,
): void {
  // Event handlers are internal-only, no HTTP route
  if (capability.kind === 'eventHandler') return;

  const method = capabilityHttpMethod(capability);
  const path = `/api/${capability.domain}/${toKebabCase(capability.name)}`;
  const upload = streamedUploadFieldOf(capability.input);
  const bypassTenantScope = capability.access?.tenantScoped === false;
  const canonicalName = getCanonicalCapabilityName(capability);
  const defaultLocale = config.defaultLocale ?? 'en';
  const resolveLocale = createLocaleResolver(
    defaultLocale,
    config.supportedLocales ?? [defaultLocale],
  );

  const executeHandler = async (
    request: FastifyRequest,
    reply: FastifyReply,
    carrier?: string,
  ): Promise<FastifyReply | undefined> => {
    // `requestIds.expose`: one id for this request, in the answer, the log line and the audit row.
    // Off (the default): the answer is as before; see request-id.ts.
    const ids = requestIdsFor(request, config.requestIds);
    const requestId = ids.echoed;
    if (ids.exposed) reply.header(REQUEST_ID_HEADER, ids.exposed);

    let authContext: Awaited<ReturnType<AuthAdapter['authenticate']>>;

    if (!config.requestAuthenticator) {
      const authHeader = request.headers.authorization;
      const auth = await config.authAdapter.authenticate(authHeader);
      authContext = auth ?? {
        userId: undefined,
        roles: [],
        scopes: [],
        provider: 'anonymous',
      };
    } else {
      const authResult = await config.requestAuthenticator.authenticate(
        buildAuthenticationRequest(request),
      );

      if (authResult.status === 'authenticated') {
        authContext = authResult.auth;
      } else if (authResult.status === 'anonymous') {
        if (authResult.clearCookieHeader) {
          reply.header('set-cookie', authResult.clearCookieHeader);
        }
        if (!capability.access?.public) {
          reply
            .status(401)
            .header('www-authenticate', 'Bearer')
            .send({
              error: {
                code: 'unauthorized',
                message: 'Authentication required',
                ...(requestId ? { requestId } : {}),
              },
            });
          return;
        }
        authContext = {
          userId: undefined,
          roles: [],
          scopes: [],
          provider: 'anonymous',
        };
      } else {
        const httpFailure = authenticationFailureToHttp(authResult, requestId);
        reply.status(httpFailure.statusCode);
        if (httpFailure.headers) {
          for (const [key, value] of Object.entries(httpFailure.headers)) {
            reply.header(key, value);
          }
        }
        reply.send(httpFailure.body);
        return;
      }
    }

    // 2. Build execution context
    const locale = resolveLocale(request.headers);
    // The synchronous factory stays the only path when no resolver is supplied:
    // nothing extra is awaited between authentication and execution.
    let deps: ContextDependencies;
    let requestDb = config.db;
    if (config.resolveDependencies) {
      try {
        const resolved = await config.resolveDependencies(authContext, {
          bypassTenantScope,
          locale,
        });
        releaseWhenDone(reply, resolved.release);
        deps = resolved.dependencies;
        requestDb = resolved.db;
      } catch (err) {
        const failure = dependencyResolutionToHttp(err, requestId);
        reply.status(failure.statusCode).send(failure.body);
        return;
      }
    } else {
      deps = config.createDependencies(authContext, { bypassTenantScope, locale });
    }
    deps.correlationId = ids.correlationId;
    deps.traceparent = carrier ?? validatedTraceparent(deps.traceparent);
    deps.onTelemetrySpan = config.onTelemetrySpan;
    deps.request = {
      sourceIp: request.ip,
      userAgent: request.headers['user-agent'],
    };
    const ctx: ExecutionContext = createExecutionContext(deps);

    // 3. Extract input (query params for GET, body for POST)
    // An upload route: the body is the raw bytes (a stream), the other fields come from the
    // `x-plumbus-input` header or the query string. Nothing is read before the handler reads it.
    let input: unknown;
    if (upload) {
      let fields: Record<string, unknown>;
      try {
        fields = uploadRequestFields(request.headers[UPLOAD_INPUT_HEADER], () =>
          coerceQueryParams(request.query, capability.input),
        );
      } catch (err) {
        const { statusCode, body } = httpRefusal(err as never, ids.exposed);
        reply.status(statusCode).send(body);
        return;
      }
      const lengthHeader = request.headers['content-length'];
      const declaredLength =
        typeof lengthHeader === 'string' && /^\d+$/.test(lengthHeader)
          ? Number(lengthHeader)
          : undefined;
      const body = streamedUpload(request.body as AsyncIterable<Uint8Array>, {
        contentType: request.headers['content-type'],
        ...(declaredLength !== undefined ? { contentLength: declaredLength } : {}),
        maxBytes: upload.options.maxBytes,
        ...(upload.options.contentTypes ? { contentTypes: upload.options.contentTypes } : {}),
      });
      // A body the handler did not read to the end (refused, or not needed) is not drained:
      // the connection is closed once the answer is out.
      reply.raw.once?.('finish', () => {
        if (!body.consumed) request.raw.destroy();
      });
      input = { ...fields, [upload.field]: body };
    } else {
      input = method === 'GET' ? coerceQueryParams(request.query, capability.input) : request.body;
    }

    // 4. Execute capability (jobs dispatched async via queue if available)
    const jobQueue = capability.kind === 'job' ? config.jobQueue : undefined;
    // Queues the job and answers with its id: run directly below, or inside the idempotency
    // claim (4b) when the job declares `api.idempotency.required`, so a retry with the same key
    // replays the first job id instead of queueing the job again.
    const dispatchJob = async (
      queue: NonNullable<typeof jobQueue>,
      jobInput: Record<string, unknown>,
    ): Promise<CapabilityResult<{ jobId: string; status: 'accepted' }>> => {
      const jobId = await dispatchQueuedJob({
        traceparent: ctx.__runtime?.traceparent,
        db: requestDb,
        jobQueue: queue,
        capability,
        input: jobInput,
        auth: ctx.auth,
        source: JobExecutionSource.Http,
      });
      return { success: true, data: { jobId, status: 'accepted' } };
    };
    if (jobQueue) {
      const authz = evaluateAccess(capability.access, ctx.auth);
      if (!authz.allowed) {
        const err = accessDenialError(authz, { capability: canonicalName });
        const { statusCode, body } = httpRefusal(err, ids.exposed);
        return reply.status(statusCode).send(body);
      }
      const parsed = safeParseBounded(capability.input, input);
      if (!parsed.success) {
        const err = ctx.errors.validation('Invalid input', { capability: canonicalName });
        const { statusCode, body } = httpRefusal(err, ids.exposed);
        return reply.status(statusCode).send(body);
      }
      if (capability.api?.idempotency?.required !== true) {
        const dispatched = await dispatchJob(jobQueue, parsed.data as Record<string, unknown>);
        if (dispatched.success) reply.status(202).send({ data: dispatched.data });
        return;
      }
    }
    // A queued job answers 202 (accepted), first time and on replay; everything else 200.
    const successStatus = jobQueue ? 202 : 200;

    // 4b. Declared idempotency (`api.idempotency.required`): the key is demanded, and the
    // outcome of one execution is what every later request with that key receives.
    const idempotency = capability.api?.idempotency;
    // A caller the capability refuses is answered by the executor as always (403, audited)
    // before any header is looked at, so authorization never leaks behind a validation answer.
    // A query served as GET reads and is not claimed; an action or job declared GET still
    // writes, so its declared idempotency applies whatever the method.
    // A capability that demands a transactional commit takes its key below (`runTransactional`).
    const transactional = requiresTransactionalIdempotency(capability);
    const idempotencyApplies =
      idempotency?.required === true &&
      !transactional &&
      (method !== 'GET' || capability.kind !== 'query') &&
      evaluateAccess(capability.access, ctx.auth).allowed;
    if (idempotencyApplies && idempotency) {
      // A key is claimed per principal (`operation:tenant:user:key`). Callers without a user id
      // (anonymous visitors of a public capability) share one principal, so a claim could not
      // tell them apart: one visitor's key, sent by another with the same input, would replay
      // the first visitor's stored result. Running them without a claim instead would break
      // the declared at-most-once guarantee. Neither is safe, so they are refused (401): a
      // capability that requires idempotency needs an identified caller to key it under.
      if (!ctx.auth.userId) {
        const err = new UnauthorizedError('Authentication required', {
          capability: canonicalName,
          reason: 'idempotency-principal-required',
        });
        const { statusCode, body } = httpRefusal(err, ids.exposed);
        reply.status(statusCode).header('www-authenticate', 'Bearer').send(body);
        return;
      }
      const headerName = (idempotency.header ?? 'Idempotency-Key').toLowerCase();
      const rawKey = request.headers[headerName];
      const idempotencyKey = Array.isArray(rawKey) ? rawKey[0] : rawKey;
      if (typeof idempotencyKey !== 'string' || idempotencyKey.length === 0) {
        const err = ctx.errors.validation(
          `Missing required header: ${idempotency.header ?? 'Idempotency-Key'}`,
          { capability: canonicalName, reason: 'idempotency-key-required' },
        );
        const { statusCode, body } = httpRefusal(err, ids.exposed);
        reply.status(statusCode).send(body);
        return;
      }
      // Only a request that would execute claims a key: invalid input is answered by the
      // executor as always, and leaves nothing behind for a retry to hit.
      const parsed = safeParseBounded(capability.input, input);
      const principal: IdempotencyPrincipal = {
        userId: ctx.auth.userId,
        tenantId: ctx.auth.tenantId,
      };
      if (parsed.success) {
        const store = idempotencyStoreOf(config);
        const operationId = capability.api?.operationId ?? canonicalName;
        const storeKey = buildIdempotencyStoreKey(operationId, principal, idempotencyKey);
        const authorityOf = (auth: ExecutionContext['auth']) => ({
          roles: [...auth.roles].sort(),
          scopes: [...auth.scopes].sort(),
        });
        // A role change can change the shape of a permitted result (e.g. staff vs student).
        // Never reuse that result across different authority, even for the same person/input.
        const authority = hashPayload(authorityOf(ctx.auth));
        let payloadHash: string;
        try {
          payloadHash = hashPayload({ input: parsed.data, authority });
        } catch (hashErr) {
          if (!(hashErr instanceof PayloadTooDeepError)) throw hashErr;
          // A body nested past the fingerprint's depth cap is malformed input, answered like
          // any other validation failure — not an unhandled RangeError from the hasher.
          const err = ctx.errors.validation('Request body nests too deeply', {
            capability: canonicalName,
            reason: 'payload-too-deep',
          });
          const { statusCode, body } = httpRefusal(err, ids.exposed);
          reply.status(statusCode).send(body);
          return;
        }
        const ttlMs =
          idempotency.ttl !== undefined ? parseIdempotencyTtl(idempotency.ttl) : undefined;
        // By default the key lives where the capability's transaction runs: the request's
        // database. A store with `resolveDatabase` may put it elsewhere (a tenant's plane);
        // it reads the caller from `auth`.
        const storeOptions: IdempotencyStoreOptions = {
          ...(ttlMs !== undefined ? { ttlMs } : {}),
          database: requestDb,
          plane: requestDb === config.db ? 'spine' : 'tenant',
          auth: ctx.auth,
        };

        // A cached result is still a disclosure. Refresh session/dependency authority after an
        // in-flight wait (where time passed while another request ran); on an immediate replay
        // `ctx` was just resolved for this request, so reuse it without taking a second lease.
        const replay = async (result: unknown, waited: boolean) => {
          try {
            let current = ctx;
            if (waited) {
              let fresh: ContextDependencies;
              if (config.resolveDependencies) {
                const resolvedAgain = await config.resolveDependencies(authContext, {
                  bypassTenantScope,
                  locale,
                });
                releaseWhenDone(reply, resolvedAgain.release);
                fresh = resolvedAgain.dependencies;
              } else {
                fresh = config.createDependencies(authContext, { bypassTenantScope, locale });
              }
              fresh.correlationId = deps.correlationId;
              fresh.traceparent = deps.traceparent;
              fresh.onTelemetrySpan = config.onTelemetrySpan;
              fresh.request = deps.request;
              current = createExecutionContext(fresh);
            }
            if (
              current.auth.userId !== principal.userId ||
              current.auth.tenantId !== principal.tenantId
            ) {
              throw current.errors.forbidden('Idempotency replay principal changed');
            }
            if (waited && hashPayload(authorityOf(current.auth)) !== authority) {
              throw current.errors.forbidden('Idempotency replay authority changed');
            }
            const authorized = await authorizeCapability(capability, current, parsed.data);
            if (!authorized.success) {
              const failure = httpRefusal(authorized.error, ids.exposed);
              reply.status(failure.statusCode).send(failure.body);
              return;
            }
            reply.status(successStatus).send({ data: result });
          } catch (error) {
            const failure = dependencyResolutionToHttp(error, requestId);
            reply.status(failure.statusCode).send(failure.body);
          }
        };

        const outcome = await executeIdempotently({
          store,
          key: storeKey,
          payloadHash,
          principal,
          options: storeOptions,
          execute: (executeOptions) =>
            jobQueue
              ? dispatchJob(jobQueue, parsed.data as Record<string, unknown>)
              : executeCapability(capability, ctx, input, executeOptions),
        });
        if (outcome.kind === 'replay') {
          await replay(outcome.result, outcome.waited);
          return;
        }
        if (outcome.kind === 'conflict') {
          // A different payload under the same key is unprocessable (422); a key presented
          // by another principal conflicts (409).
          const err = ctx.errors.conflict(
            outcome.reason === 'principal'
              ? 'Idempotency key belongs to a different principal'
              : 'Idempotency key reused with different input',
            {
              capability: canonicalName,
              reason: 'idempotency-conflict',
              conflict: outcome.reason,
              ...(outcome.reason === 'payload' ? { httpStatus: 422 } : {}),
            },
          );
          const { statusCode, body } = httpRefusal(err, ids.exposed);
          reply.status(statusCode).send(body);
          return;
        }
        if (outcome.kind === 'in-progress') {
          const err = ctx.errors.conflict('A request with this idempotency key is in progress', {
            capability: canonicalName,
            reason: 'idempotency-in-progress',
          });
          const { statusCode, body } = httpRefusal(err, ids.exposed);
          reply.header('retry-after', String(outcome.retryAfterSeconds));
          reply.status(statusCode).send(body);
          return;
        }
        if (outcome.kind === 'aborted') {
          const { statusCode, body } = httpRefusal(outcome.error, ids.exposed);
          reply.status(statusCode).send(body);
          return;
        }

        const claimed = outcome.result;
        if (claimed.success) {
          reply.status(successStatus).send({ data: claimed.data });
          return;
        }
        const httpError = httpRefusal(claimed.error, ids.exposed);
        reply.status(httpError.statusCode).send(httpError.body);
        fireCapabilityErrorHook(
          config.onCapabilityError,
          {
            capabilityName: capability.name,
            domain: capability.domain,
            errorCode: claimed.error.code,
            errorMessage: claimed.error.message,
            metadata: claimed.error.metadata,
            userId: ctx.auth.userId,
            tenantId: ctx.auth.tenantId,
            sourceIp: request.ip,
            userAgent: request.headers['user-agent'],
            db: requestDb,
            source: 'http',
            ...(ids.exposed ? { requestId: ids.exposed } : {}),
          },
          claimed.error,
          {
            ...capabilityExecutionDetails(capability, ctx),
            httpMethod: method,
            httpRoute: path,
            httpStatus: httpError.statusCode,
          },
        );
        return;
      }
    }

    const result = transactional
      ? await runTransactional(capability, ctx, input, request, {
          database: requestDb,
          plane: requestDb === config.db ? 'spine' : 'tenant',
        })
      : await executeCapability(capability, ctx, input);

    if (result.success && isStreamedBody(result.data)) {
      // A streamed answer (`output: streamedBodyOutput`): the bytes are the body. The
      // capability already succeeded and was audited; a source that fails while it is read
      // ends the response abruptly, and the failure is logged here.
      // Returned so Fastify waits for the stream instead of ending an async handler's reply.
      return sendStreamedBody(reply, result.data, (error) => {
        ctx.logger.error(`Capability "${canonicalName}" streamed answer failed while sending`, {
          capability: canonicalName,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }
    if (result.success) {
      reply.status(200).send({ data: result.data });
    } else {
      const httpError = httpRefusal(result.error, ids.exposed);
      reply.status(httpError.statusCode).send(httpError.body);

      // Fire error hook (fire-and-forget, never blocks the response).
      fireCapabilityErrorHook(
        config.onCapabilityError,
        {
          capabilityName: capability.name,
          domain: capability.domain,
          errorCode: result.error.code,
          errorMessage: result.error.message,
          metadata: result.error.metadata,
          userId: ctx.auth.userId,
          tenantId: ctx.auth.tenantId,
          sourceIp: request.ip,
          userAgent: request.headers['user-agent'],
          db: requestDb,
          source: 'http',
          ...(ids.exposed ? { requestId: ids.exposed } : {}),
        },
        result.error,
        {
          ...capabilityExecutionDetails(capability, ctx),
          httpMethod: method,
          httpRoute: path,
          httpStatus: httpError.statusCode,
        },
      );
    }
  };

  /*
   * Every method a capability may declare, not just the two the `kind` fallback produces. A
   * declared `PATCH` that silently registered as `POST` is the same defect as a declared `POST`
   * served as `GET`: the contract says one thing and the wire does another.
   */
  const handler = async (
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<FastifyReply | undefined> => {
    const span = startTelemetrySpan(
      request.headers.traceparent,
      'request',
      getCanonicalCapabilityName(capability),
      config.onTelemetrySpan,
    );
    try {
      return await executeHandler(request, reply, span.traceparent);
    } catch (error) {
      span.finish('error');
      throw error;
    } finally {
      span.finish(reply.statusCode >= 500 ? 'error' : reply.statusCode >= 400 ? 'refused' : 'ok');
    }
  };
  const options = { onSend: challengeUnauthorized };
  if (upload) {
    // The body reaches the handler unparsed: in its own scope, every content type is handed
    // over as the request stream (Fastify's body limit does not apply; `maxBytes` does).
    app.register(async (scope) => {
      scope.removeAllContentTypeParsers();
      scope.addContentTypeParser('*', (_request, payload, done) => done(null, payload));
      scope.route({ method, url: path, ...options, handler });
    });
    return;
  }
  switch (method) {
    case 'GET':
      app.get(path, options, handler);
      break;
    case 'PATCH':
      app.patch(path, options, handler);
      break;
    case 'PUT':
      app.put(path, options, handler);
      break;
    case 'DELETE':
      app.delete(path, options, handler);
      break;
    default:
      app.post(path, options, handler);
  }
}

/**
 * Every `401` a capability route sends names the scheme to authenticate with, whether the
 * request authenticator refused it before the handler or the access check found no identity.
 */
async function challengeUnauthorized(
  _request: FastifyRequest,
  reply: FastifyReply,
  payload: unknown,
): Promise<unknown> {
  if (reply.statusCode === 401 && !reply.hasHeader('www-authenticate')) {
    reply.header('www-authenticate', 'Bearer');
  }
  return payload;
}

/**
 * Register routes for multiple capabilities at once.
 *
 * An `action` or `job` capability declared `api.method: 'GET'` is named in a warning, or
 * refused before any route is registered under `config.rejectActionsOverGet`.
 */
export function registerAllRoutes(
  app: FastifyInstance,
  capabilities: CapabilityContract[],
  config: RouteGeneratorConfig,
): void {
  checkActionsOverGet(app, capabilities, config.rejectActionsOverGet === true);
  for (const cap of capabilities) {
    registerCapabilityRoute(app, cap, config);
  }
}

function checkActionsOverGet(
  app: FastifyInstance,
  capabilities: CapabilityContract[],
  reject: boolean,
): void {
  const names = capabilities
    .filter(
      (cap) => (cap.kind === 'action' || cap.kind === 'job') && capabilityHttpMethod(cap) === 'GET',
    )
    .map(
      (cap) =>
        `GET /api/${cap.domain}/${toKebabCase(cap.name)} (${getCanonicalCapabilityName(cap)})`,
    );
  if (names.length === 0) return;
  if (reject) {
    throw new PlumbusError(
      ErrorCode.Validation,
      `Action and job capabilities must not be exposed via GET (rejectActionsOverGet): ${names.join('; ')}`,
      { reason: 'action-over-get', routes: names },
    );
  }
  app.log.warn(
    { routes: names },
    '[plumbus] Action or job capabilities are exposed via GET (rejectActionsOverGet: false). ' +
      'Cookie CSRF protection only covers POST/PUT/PATCH/DELETE, so a cross-site link or image ' +
      "can trigger them with the visitor's session cookie. Expose them with POST/PATCH/PUT/DELETE " +
      'and set `rejectActionsOverGet: true`.',
  );
}

export interface StreamingRouteOptions {
  /**
   * Opt-in (default `false`): when `true`, sets `ctx.signal` to a disconnect
   * signal and closes the upstream async iterator if the client disconnects.
   * Overrides `config.abortOnDisconnect` when supplied.
   */
  abortOnDisconnect?: boolean;
}

/**
 * Register a streaming SSE endpoint for a capability.
 * The callback receives an ExecutionContext and input, and should yield AIStreamEvents
 * via ctx.ai.streamGenerate(). Events are forwarded to the client as SSE.
 *
 * Path: POST /api/{domain}/{capability-name}/stream
 */
export function registerStreamingRoute(
  app: FastifyInstance,
  capability: CapabilityContract,
  config: RouteGeneratorConfig,
  streamHandler: (
    ctx: ExecutionContext,
    input: Record<string, unknown>,
  ) => AsyncIterable<import('../types/context.js').AIStreamEvent>,
  options?: StreamingRouteOptions,
): void {
  const path = `/api/${capability.domain}/${toKebabCase(capability.name)}/stream`;
  const bypassTenantScope = capability.access?.tenantScoped === false;
  const canonicalName = getCanonicalCapabilityName(capability);
  const defaultLocale = config.defaultLocale ?? 'en';
  const resolveLocale = createLocaleResolver(
    defaultLocale,
    config.supportedLocales ?? [defaultLocale],
  );
  const abortOnDisconnect = (options?.abortOnDisconnect ?? config.abortOnDisconnect) === true;

  const executeStream = async (request: FastifyRequest, reply: FastifyReply, carrier?: string) => {
    // `requestIds.expose`: one id for this request, in the answer, the log line and the audit row.
    // Off (the default): the answer is as before; see request-id.ts.
    const ids = requestIdsFor(request, config.requestIds);
    const requestId = ids.echoed;
    if (ids.exposed) reply.header(REQUEST_ID_HEADER, ids.exposed);

    let authContext: Awaited<ReturnType<AuthAdapter['authenticate']>>;

    if (!config.requestAuthenticator) {
      const authHeader = request.headers.authorization;
      const auth = await config.authAdapter.authenticate(authHeader);
      authContext = auth ?? {
        userId: undefined,
        roles: [],
        scopes: [],
        provider: 'anonymous',
      };
    } else {
      const authResult = await config.requestAuthenticator.authenticate(
        buildAuthenticationRequest(request),
      );

      if (authResult.status === 'authenticated') {
        authContext = authResult.auth;
      } else if (authResult.status === 'anonymous') {
        if (authResult.clearCookieHeader) {
          reply.header('set-cookie', authResult.clearCookieHeader);
        }
        if (!capability.access?.public) {
          reply
            .status(401)
            .header('www-authenticate', 'Bearer')
            .send({
              error: {
                code: 'unauthorized',
                message: 'Authentication required',
                ...(requestId ? { requestId } : {}),
              },
            });
          return;
        }
        authContext = {
          userId: undefined,
          roles: [],
          scopes: [],
          provider: 'anonymous',
        };
      } else {
        const httpFailure = authenticationFailureToHttp(authResult, requestId);
        reply.status(httpFailure.statusCode);
        if (httpFailure.headers) {
          for (const [key, value] of Object.entries(httpFailure.headers)) {
            reply.header(key, value);
          }
        }
        reply.send(httpFailure.body);
        return;
      }
    }

    // 2. Build context
    const locale = resolveLocale(request.headers);
    let deps: ContextDependencies;
    if (config.resolveDependencies) {
      try {
        const resolved = await config.resolveDependencies(authContext, {
          bypassTenantScope,
          locale,
        });
        releaseWhenDone(reply, resolved.release);
        deps = resolved.dependencies;
      } catch (err) {
        const failure = dependencyResolutionToHttp(err, requestId);
        reply.status(failure.statusCode).send(failure.body);
        return;
      }
    } else {
      deps = config.createDependencies(authContext, { bypassTenantScope, locale });
    }
    deps.correlationId = ids.correlationId;
    deps.traceparent = carrier ?? validatedTraceparent(deps.traceparent);
    deps.onTelemetrySpan = config.onTelemetrySpan;
    const disconnectController = abortOnDisconnect ? new AbortController() : undefined;
    deps.request = {
      sourceIp: request.ip,
      userAgent: request.headers['user-agent'],
    };
    if (disconnectController) {
      deps.signal = disconnectController.signal;
    }
    const ctx: ExecutionContext = createExecutionContext(deps);

    // 3. Extract input
    const input = (request.body ?? {}) as Record<string, unknown>;

    const authz = evaluateAccess(capability.access, ctx.auth);
    if (!authz.allowed) {
      const err = accessDenialError(authz, { capability: canonicalName });
      reply.raw.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        ...(ids.exposed ? { [REQUEST_ID_HEADER]: ids.exposed } : {}),
      });
      reply.raw.write(
        `data: ${JSON.stringify(sseRefusal(errorToSsePayload(err), ids.exposed))}\n\n`,
      );
      reply.raw.end();
      return;
    }
    const parsed = safeParseBounded(capability.input, input);
    if (!parsed.success) {
      const err = ctx.errors.validation('Invalid input', { capability: canonicalName });
      reply.raw.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        ...(ids.exposed ? { [REQUEST_ID_HEADER]: ids.exposed } : {}),
      });
      reply.raw.write(
        `data: ${JSON.stringify(sseRefusal(errorToSsePayload(err), ids.exposed))}\n\n`,
      );
      reply.raw.end();
      return;
    }

    // 4. Set SSE headers & wire disconnect/backpressure handling
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      ...(ids.exposed ? { [REQUEST_ID_HEADER]: ids.exposed } : {}),
    });

    let disconnected = false;
    const onDisconnect = () => {
      if (!reply.raw.writableFinished) {
        disconnected = true;
        disconnectController?.abort(new Error('Client disconnected'));
      }
    };
    if (abortOnDisconnect) {
      request.raw?.once?.('aborted', onDisconnect);
      reply.raw?.once?.('close', onDisconnect);
    }

    // Created inside the try: the SSE headers are already sent, so a handler (or its
    // iterator factory) that throws synchronously must still get a sanitized error event,
    // listener teardown and an ended stream instead of escaping to the framework.
    let iterator: AsyncIterator<unknown> | undefined;
    try {
      const iterable = streamHandler(ctx, parsed.data as Record<string, unknown>);
      iterator = iterable[Symbol.asyncIterator]();
      while (true) {
        if (abortOnDisconnect && (disconnected || reply.raw.destroyed || reply.raw.writableEnded)) {
          break;
        }
        const next = await iterator.next();
        if (next.done) {
          break;
        }
        if (disconnected || reply.raw.destroyed || reply.raw.writableEnded) {
          if (abortOnDisconnect) break;
          continue;
        }
        const ok = reply.raw.write(`data: ${JSON.stringify(next.value)}\n\n`);
        if (ok === false && typeof reply.raw.once === 'function') {
          await new Promise<void>((resolve) => {
            const done = () => {
              reply.raw.off?.('drain', done);
              reply.raw.off?.('close', done);
              reply.raw.off?.('error', done);
              resolve();
            };
            reply.raw.once('drain', done);
            reply.raw.once('close', done);
            reply.raw.once('error', done);
          });
        }
      }
    } catch (err) {
      if (!disconnected && !reply.raw.destroyed && !reply.raw.writableEnded) {
        const payload = sseRefusal(unknownErrorToSsePayload(err), ids.exposed);
        reply.raw.write(`data: ${JSON.stringify(payload)}\n\n`);
      }
    } finally {
      if (abortOnDisconnect) {
        request.raw?.off?.('aborted', onDisconnect);
        reply.raw?.off?.('close', onDisconnect);
      }
      const started = iterator;
      if (started !== undefined) {
        await Promise.resolve()
          .then(() => started.return?.())
          .catch(() => {});
      }
      if (!reply.raw.destroyed && !reply.raw.writableEnded) {
        reply.raw.end();
      }
    }
  };
  app.post(path, async (request: FastifyRequest, reply: FastifyReply) => {
    const span = startTelemetrySpan(
      request.headers.traceparent,
      'request',
      `${canonicalName}.stream`,
      config.onTelemetrySpan,
    );
    try {
      await executeStream(request, reply, span.traceparent);
    } catch (error) {
      span.finish('error');
      throw error;
    } finally {
      span.finish(reply.statusCode >= 500 ? 'error' : reply.statusCode >= 400 ? 'refused' : 'ok');
    }
  });
}

/**
 * Shape a failure from `resolveDependencies` into an HTTP response.
 *
 * A `PlumbusError` keeps its own code and status — a resolver that refuses an
 * unknown tenant with `notFound`, or an untenanted request with `forbidden`,
 * reaches the client as that. Anything else becomes a generic 500 so an
 * infrastructure failure (a connection string, a routing table) is never echoed
 * back to the caller. Streaming routes call this before any SSE header is
 * written, so the refusal is a plain HTTP status there too.
 */
function dependencyResolutionToHttp(err: unknown, requestId: string | undefined): HttpRefusal {
  const mapped = isPlumbusError(err)
    ? errorToHttpResponse(err)
    : {
        statusCode: 500,
        body: { error: { code: 'internal', message: GENERIC_INTERNAL_MESSAGE } },
      };
  return {
    statusCode: mapped.statusCode,
    body: requestId ? withRequestId(mapped.body, requestId) : mapped.body,
  };
}

interface HttpRefusal {
  statusCode: number;
  body: {
    error: {
      code: string;
      message: string;
      metadata?: Record<string, unknown>;
      requestId?: string;
    };
  };
}

/**
 * A capability's refusal or failure as the route sends it: `errorToHttpResponse`, plus — under
 * `requestIds.expose` — the request id a person can read to support and an operator can find in
 * the log and audit trail. Without an exposed id the body is exactly `errorToHttpResponse`'s.
 */
function httpRefusal(
  err: Parameters<typeof errorToHttpResponse>[0],
  requestId: string | undefined,
): HttpRefusal {
  const mapped = errorToHttpResponse(err);
  return requestId
    ? { statusCode: mapped.statusCode, body: withRequestId(mapped.body, requestId) }
    : mapped;
}

/** An SSE error payload with `requestId` added when the id is exposed; else unchanged. */
function sseRefusal<P extends { error: Record<string, unknown> }>(
  payload: P,
  requestId: string | undefined,
): P {
  return requestId ? withRequestId(payload, requestId) : payload;
}

export const LOCALE_COOKIE_NAME = 'plumbus-ui-locale';

const DEFAULT_LOCALE_COOKIE_REGEX = new RegExp(`(?:^|;\\s*)${LOCALE_COOKIE_NAME}=([^;]+)`);
const cookieRegexCache = new Map<string, RegExp>([
  [LOCALE_COOKIE_NAME, DEFAULT_LOCALE_COOKIE_REGEX],
]);
const MAX_COOKIE_REGEX_CACHE = 64;
const LOCALE_SET_THRESHOLD = 8;

function getLocaleCookieRegex(cookieName: string): RegExp {
  if (cookieName === LOCALE_COOKIE_NAME) return DEFAULT_LOCALE_COOKIE_REGEX;
  let regex = cookieRegexCache.get(cookieName);
  if (!regex) {
    regex = new RegExp(`(?:^|;\\s*)${cookieName}=([^;]+)`);
    if (cookieRegexCache.size < MAX_COOKIE_REGEX_CACHE) {
      cookieRegexCache.set(cookieName, regex);
    }
  }
  return regex;
}

interface CompiledLocaleOptions {
  defaultLocale: string;
  supportedLocales: readonly string[];
  supportedSet: ReadonlySet<string> | undefined;
  prefixMap: ReadonlyMap<string, string> | undefined;
  cookieRegex: RegExp;
}

function compileLocaleOptions(options: {
  defaultLocale: string;
  supportedLocales: readonly string[];
  cookieName?: string;
}): CompiledLocaleOptions {
  const { defaultLocale, supportedLocales, cookieName = LOCALE_COOKIE_NAME } = options;
  const supportedSet = new Set(supportedLocales);
  const prefixMap = new Map<string, string>();
  for (let i = 0; i < supportedLocales.length; i++) {
    const locale = supportedLocales[i];
    if (!locale) continue;
    const dash = locale.indexOf('-');
    const prefix = dash === -1 ? locale : locale.slice(0, dash);
    if (!prefixMap.has(prefix)) {
      prefixMap.set(prefix, locale);
    }
  }
  return {
    defaultLocale,
    supportedLocales,
    supportedSet,
    prefixMap,
    cookieRegex: getLocaleCookieRegex(cookieName),
  };
}

function isImmutablyFrozenArray(values: readonly string[]): boolean {
  if (!Array.isArray(values) || !Object.isFrozen(values)) return false;
  for (let i = 0; i < values.length; i++) {
    const desc = Object.getOwnPropertyDescriptor(values, i);
    if (!desc || !('value' in desc) || desc.writable || desc.configurable) {
      return false;
    }
  }
  return true;
}

function snapshotLocales(values: readonly string[]): string[] {
  const len = values.length;
  const copy = new Array<string>(len);
  for (let i = 0; i < len; i++) {
    copy[i] = values[i] as string;
  }
  return copy;
}

function createLocaleResolver(
  defaultLocale: string,
  supportedLocales: readonly string[],
): (headers: Record<string, string | string[] | undefined>) => string {
  const isImmutable = isImmutablyFrozenArray(supportedLocales);
  let snapshot = isImmutable ? supportedLocales : snapshotLocales(supportedLocales);
  let compiled = compileLocaleOptions({
    defaultLocale,
    supportedLocales: snapshot,
  });

  return (headers) => {
    if (!isImmutable) {
      const len = supportedLocales.length;
      let nextSnapshot: string[] | undefined;
      if (len !== snapshot.length) {
        nextSnapshot = snapshotLocales(supportedLocales);
      } else {
        for (let i = 0; i < len; i++) {
          const current = supportedLocales[i] as string;
          if (nextSnapshot !== undefined) {
            nextSnapshot[i] = current;
          } else if (current !== snapshot[i]) {
            nextSnapshot = new Array<string>(len);
            for (let j = 0; j < i; j++) {
              nextSnapshot[j] = snapshot[j] as string;
            }
            nextSnapshot[i] = current;
          }
        }
      }
      if (nextSnapshot !== undefined) {
        snapshot = nextSnapshot;
        compiled = compileLocaleOptions({
          defaultLocale,
          supportedLocales: snapshot,
        });
      }
    }
    return resolveRequestLocaleCompiled(headers, compiled);
  };
}

function matchSupportedLocale(
  tag: string,
  supportedLocales: readonly string[],
  supportedSet: ReadonlySet<string> | undefined,
  prefixMap: ReadonlyMap<string, string> | undefined,
): string | undefined {
  if (supportedSet !== undefined) {
    if (supportedSet.has(tag)) return tag;
    const dash = tag.indexOf('-');
    const langPrefix = dash === -1 ? tag : tag.slice(0, dash);
    if (langPrefix && prefixMap !== undefined) {
      return prefixMap.get(langPrefix);
    }
    return undefined;
  }

  if (supportedLocales.includes(tag)) return tag;
  const dash = tag.indexOf('-');
  const langPrefix = dash === -1 ? tag : tag.slice(0, dash);
  if (langPrefix) {
    const prefixWithDash = `${langPrefix}-`;
    for (let i = 0; i < supportedLocales.length; i++) {
      const locale = supportedLocales[i];
      if (locale === langPrefix || locale?.startsWith(prefixWithDash)) {
        return locale;
      }
    }
  }
  return undefined;
}

function resolveRequestLocaleCompiled(
  headers: Record<string, string | string[] | undefined>,
  compiled: CompiledLocaleOptions,
): string {
  const { defaultLocale, supportedLocales, supportedSet, prefixMap, cookieRegex } = compiled;

  const cookieHeader = headers.cookie;
  if (typeof cookieHeader === 'string') {
    const match = cookieRegex.exec(cookieHeader);
    const cookieLocale = match?.[1]?.trim();
    if (cookieLocale) {
      if (supportedSet !== undefined) {
        if (supportedSet.has(cookieLocale)) return cookieLocale;
      } else if (supportedLocales.includes(cookieLocale)) {
        return cookieLocale;
      }
    }
  }

  const acceptLanguage = headers['accept-language'];
  if (typeof acceptLanguage === 'string') {
    let start = 0;
    const len = acceptLanguage.length;
    let bestQ = -Infinity;
    let bestLocale: string | undefined;

    while (start <= len) {
      let comma = acceptLanguage.indexOf(',', start);
      if (comma === -1) comma = len;
      const part = acceptLanguage.slice(start, comma).trim();
      start = comma + 1;
      if (!part) continue;

      const semi = part.indexOf(';');
      let rawTag: string;
      let q = 1;
      if (semi === -1) {
        rawTag = part;
      } else {
        rawTag = part.slice(0, semi).trim();
        const secondSemi = part.indexOf(';', semi + 1);
        const qPart = (
          secondSemi === -1 ? part.slice(semi + 1) : part.slice(semi + 1, secondSemi)
        ).trim();
        if (qPart.startsWith('q=')) {
          const parsed = Number.parseFloat(qPart.slice(2));
          q = Number.isFinite(parsed) ? parsed : 0;
        }
      }
      if (!rawTag || q <= bestQ) continue;

      const tag = rawTag.toLowerCase();
      const matched = matchSupportedLocale(tag, supportedLocales, supportedSet, prefixMap);
      if (matched !== undefined) {
        bestQ = q;
        bestLocale = matched;
      }
    }

    if (bestLocale !== undefined) {
      return bestLocale;
    }
  }

  return defaultLocale;
}

export interface ResolveRequestLocaleOptions {
  defaultLocale: string;
  supportedLocales: string[];
  cookieName?: string;
}

/**
 * Resolve request locale from the `plumbus-ui-locale` cookie, then Accept-Language,
 * falling back to `defaultLocale`.
 */
export function resolveRequestLocale(
  headers: Record<string, string | string[] | undefined>,
  options: ResolveRequestLocaleOptions,
): string {
  const { defaultLocale, supportedLocales, cookieName = LOCALE_COOKIE_NAME } = options;
  if (supportedLocales.length > LOCALE_SET_THRESHOLD) {
    return resolveRequestLocaleCompiled(headers, compileLocaleOptions(options));
  }
  return resolveRequestLocaleCompiled(headers, {
    defaultLocale,
    supportedLocales,
    supportedSet: undefined,
    prefixMap: undefined,
    cookieRegex: getLocaleCookieRegex(cookieName),
  });
}

/** Match `plumbus generate` / OpenAPI paths (camelCase and snake_case → kebab-case). */
function toKebabCase(str: string): string {
  return str
    .replace(/([a-z])([A-Z])/g, '$1-$2')
    .replace(/[\s_]+/g, '-')
    .toLowerCase();
}

type CoercibleQueryKind = 'number' | 'boolean';
const queryCoercionCache = new WeakMap<object, ReadonlyMap<string, CoercibleQueryKind>>();

function getCoercibleQueryFields(schema: z.ZodTypeAny): ReadonlyMap<string, CoercibleQueryKind> {
  const cached = queryCoercionCache.get(schema);
  if (cached) return cached;
  const fields = new Map<string, CoercibleQueryKind>();
  const shape = getSchemaShape(schema);
  if (shape) {
    for (const key in shape) {
      if (!Object.hasOwn(shape, key)) continue;
      const expected = getExpectedType(shape[key]);
      if (expected === 'number' || expected === 'boolean') {
        fields.set(key, expected);
      }
    }
  }
  queryCoercionCache.set(schema, fields);
  return fields;
}

/**
 * Coerce query-string values (always strings) to the types expected by the Zod schema.
 * Handles number and boolean coercion for top-level fields in ZodObject schemas.
 * A `z.preprocess` or `.transform()` step still gets the string, which it may be there to convert;
 * see {@link coerceRefusedStrings} for when it does not.
 * Always a plain copy: Fastify's query object has no prototype, and a `z.preprocess` step
 * may change what it is given.
 */
function coerceQueryParams(query: unknown, schema: z.ZodTypeAny): Record<string, unknown> {
  const raw = (query ?? {}) as Record<string, unknown>;
  const fields = getCoercibleQueryFields(schema);

  const result: Record<string, unknown> = {};
  for (const key in raw) {
    if (!Object.hasOwn(raw, key)) continue;
    const value = raw[key];
    if (typeof value !== 'string') {
      result[key] = value;
      continue;
    }
    result[key] = coerceQueryValue(value, fields.get(key));
  }
  return hasPipe(schema) ? coerceRefusedStrings(result, schema) : result;
}

function coerceQueryValue(value: string, expected: CoercibleQueryKind | undefined): unknown {
  if (expected === 'number') {
    const n = Number(value);
    return Number.isNaN(n) ? value : n;
  }
  if (expected === 'boolean') return value === 'true' ? true : value === 'false' ? false : value;
  return value;
}

/** Convert only the strings the schema refuses because it wants a number or a boolean there. */
function coerceRefusedStrings(
  query: Record<string, unknown>,
  schema: z.ZodTypeAny,
): Record<string, unknown> {
  let issues: readonly z.core.$ZodIssue[];
  try {
    const parsed = schema.safeParse({ ...query });
    if (parsed.success) return query;
    issues = parsed.error.issues;
  } catch {
    // An async step, or one that throws: the real parse reports it.
    return query;
  }
  const result = { ...query };
  for (const issue of issues) {
    const [key] = issue.path;
    if (issue.code !== 'invalid_type' || issue.path.length !== 1 || typeof key !== 'string')
      continue;
    const value = query[key];
    if (typeof value !== 'string') continue;
    if (issue.expected === 'number') result[key] = coerceQueryValue(value, 'number');
    else if (issue.expected === 'boolean') result[key] = coerceQueryValue(value, 'boolean');
  }
  return result;
}

const pipeCache = new WeakMap<object, boolean>();

/** Whether a `z.preprocess`, `.transform()` or `.pipe()` handles the query or one of its fields. */
function hasPipe(schema: z.ZodTypeAny): boolean {
  let found = pipeCache.get(schema);
  if (found === undefined) {
    const isPiped = (value: unknown): boolean => {
      for (let current = value; current; current = zodInnerType(current)) {
        if (zodTypeName(current) === 'ZodEffects') return true;
      }
      return false;
    };
    found = isPiped(schema) || Object.values(getSchemaShape(schema) ?? {}).some(isPiped);
    pipeCache.set(schema, found);
  }
  return found;
}

/** Unwrap ZodOptional / ZodDefault / ZodNullable to find the inner type name. */
function getExpectedType(field: unknown): string | undefined {
  if (!field) return undefined;
  const typeName = zodTypeName(field);
  if (typeName === 'ZodNumber') return 'number';
  if (typeName === 'ZodBoolean') return 'boolean';
  if (typeName === 'ZodOptional' || typeName === 'ZodDefault' || typeName === 'ZodNullable') {
    return getExpectedType(zodInnerType(field));
  }
  return typeName;
}

/** Extract the shape from a ZodObject, looking through transforms and pipes. */
function getSchemaShape(schema: unknown): Record<string, unknown> | undefined {
  return zodObjectShape(schema);
}
