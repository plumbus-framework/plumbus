import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { z } from 'zod';
import type { AuthAdapter } from '../auth/adapter.js';
import type { RequestAuthenticator } from '../auth/http-authentication.js';
import { authenticationFailureToHttp, buildAuthenticationRequest } from './authentication-http.js';
import {
  errorToHttpResponse,
  errorToSsePayload,
  unknownErrorToSsePayload,
} from '../errors/http.js';
import type { EventQueue } from '../events/queue.js';
import { JobExecutionSource } from '../jobs/schema.js';
import { dispatchQueuedJob } from '../jobs/dispatch.js';
import { evaluateAccess } from '../execution/authorization.js';
import { getCanonicalCapabilityName } from '../execution/canonical-name.js';
import {
  type CapabilityErrorInfo,
  fireCapabilityErrorHook,
} from '../execution/capability-error-hook.js';
import { type CapabilityResult, executeCapability } from '../execution/capability-executor.js';
import { executeIdempotent } from '../execution/execute-idempotent.js';
import { DataValidationError, IdempotencyConfigError } from '../errors/index.js';
import { requiresTransactionalIdempotency } from '../idempotency/index.js';
import type { ContextDependencies } from '../execution/context-factory.js';
import { createExecutionContext } from '../execution/context-factory.js';
import type { CapabilityContract } from '../types/capability.js';
import type { ExecutionContext } from '../types/context.js';

const IDEMPOTENCY_KEY_HEADER = 'idempotency-key';

/**
 * These routes ignore `Idempotency-Key`, as they always have; `@plumbus/api` serves keyed
 * routes. The exception is a capability that demands `idempotency.commit: 'transactional'`:
 * running it without its key would break the promise, so here it takes the key as well.
 */
function runCapability(
  capability: CapabilityContract,
  ctx: ExecutionContext,
  input: unknown,
  request: FastifyRequest,
): Promise<CapabilityResult<unknown>> {
  if (!requiresTransactionalIdempotency(capability)) {
    return executeCapability(capability, ctx, input);
  }
  const key = request.headers[IDEMPOTENCY_KEY_HEADER];
  if (key === undefined && capability.idempotency?.mode === 'optional') {
    return executeCapability(capability, ctx, input);
  }
  const store = ctx.__runtime?.idempotencyStore;
  const name = getCanonicalCapabilityName(capability);
  if (typeof key !== 'string' || key.length === 0) {
    return Promise.resolve({
      success: false,
      error: ctx.errors.validation('An Idempotency-Key header is required', { capability: name }),
    });
  }
  if (store === undefined) {
    return Promise.resolve({
      success: false,
      error: new IdempotencyConfigError('No idempotency store is configured', {
        capability: name,
      }),
    });
  }
  return executeIdempotent(capability, ctx, input, { key, store });
}

export interface DependencyOptions {
  /** When true, repositories skip tenant-scope filtering (for cross-tenant admin access) */
  bypassTenantScope?: boolean;
  /** Resolved locale for this request (from cookie / Accept-Language) */
  locale?: string;
}

export interface RouteGeneratorConfig {
  /** Live Drizzle database connection used by the server. */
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
  /** Optional queue for dispatching async job capabilities */
  jobQueue?: EventQueue;
  /** Default locale when request headers do not resolve one */
  defaultLocale?: string;
  /** Locales supported by registered translation definitions */
  supportedLocales?: string[];
  /** Called when a capability execution fails */
  onCapabilityError?: (info: CapabilityErrorInfo) => void | Promise<void>;
  /**
   * Opt-in (default `false`): when `true`, SSE streaming routes registered via
   * `registerStreamingRoute()` set `ctx.signal` to a disconnect signal and close
   * the upstream async iterator if the client disconnects mid-stream.
   */
  abortOnDisconnect?: boolean;
}

/**
 * Register Fastify routes for a single capability.
 * HTTP method is derived from capability kind:
 *   query → GET, action → POST, job → POST (async), eventHandler → skipped
 */
export function registerCapabilityRoute(
  app: FastifyInstance,
  capability: CapabilityContract,
  config: RouteGeneratorConfig,
): void {
  // Event handlers are internal-only, no HTTP route
  if (capability.kind === 'eventHandler') return;

  const method = capability.kind === 'query' ? 'GET' : 'POST';
  const path = `/api/${capability.domain}/${toKebabCase(capability.name)}`;
  const bypassTenantScope = capability.access?.tenantScoped === false;
  const canonicalName = getCanonicalCapabilityName(capability);
  const defaultLocale = config.defaultLocale ?? 'en';
  const resolveLocale = createLocaleResolver(
    defaultLocale,
    config.supportedLocales ?? [defaultLocale],
  );
  const queryCoercionMap = method === 'GET' ? buildQueryCoercionMap(capability.input) : null;

  const handler = async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const requestId = resolveRequestCorrelationId(request.headers);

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
    const deps = config.createDependencies(authContext, { bypassTenantScope, locale });
    deps.correlationId = requestId;
    deps.request = {
      sourceIp: request.ip,
      userAgent: request.headers['user-agent'],
    };
    const ctx: ExecutionContext = createExecutionContext(deps);

    // 3. Extract input (query params for GET, body for POST)
    const input =
      method === 'GET' ? coerceQueryParamsWithMap(request.query, queryCoercionMap) : request.body;

    // 4. Execute capability (jobs dispatched async via queue if available)
    if (capability.kind === 'job' && config.jobQueue) {
      const authz = evaluateAccess(capability.access, ctx.auth);
      if (!authz.allowed) {
        const err = ctx.errors.forbidden(authz.reason ?? 'Access denied', {
          capability: canonicalName,
        });
        const { statusCode, body } = errorToHttpResponse(err);
        return reply.status(statusCode).send(body);
      }
      try {
        const jobId = await dispatchQueuedJob({
          db: config.db,
          jobQueue: config.jobQueue,
          capability,
          input: input as Record<string, unknown>,
          auth: ctx.auth,
          source: JobExecutionSource.Http,
        });
        reply.status(202).send({ data: { jobId, status: 'accepted' } });
      } catch (error) {
        if (!(error instanceof DataValidationError)) throw error;
        const err = ctx.errors.validation('Invalid input', { capability: canonicalName });
        const { statusCode, body } = errorToHttpResponse(err);
        return reply.status(statusCode).send(body);
      }
      return;
    }

    const result = await runCapability(capability, ctx, input, request);

    if (result.success) {
      reply.status(200).send({ data: result.data });
    } else {
      const httpError = errorToHttpResponse(result.error);
      reply.status(httpError.statusCode).send(httpError.body);

      // Fire error hook (fire-and-forget, never blocks the response).
      fireCapabilityErrorHook(config.onCapabilityError, {
        capabilityName: capability.name,
        domain: capability.domain,
        errorCode: result.error.code,
        errorMessage: result.error.message,
        metadata: result.error.metadata,
        userId: ctx.auth.userId,
        tenantId: ctx.auth.tenantId,
        sourceIp: request.ip,
        userAgent: request.headers['user-agent'],
        db: config.db,
        source: 'http',
      });
    }
  };

  if (method === 'GET') {
    app.get(path, handler);
  } else {
    app.post(path, handler);
  }
}

/**
 * Register routes for multiple capabilities at once.
 */
export function registerAllRoutes(
  app: FastifyInstance,
  capabilities: CapabilityContract[],
  config: RouteGeneratorConfig,
): void {
  for (const cap of capabilities) {
    registerCapabilityRoute(app, cap, config);
  }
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

  app.post(path, async (request: FastifyRequest, reply: FastifyReply) => {
    const requestId = resolveRequestCorrelationId(request.headers);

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
    const deps = config.createDependencies(authContext, { bypassTenantScope, locale });
    deps.correlationId = requestId;
    deps.request = {
      sourceIp: request.ip,
      userAgent: request.headers['user-agent'],
    };
    const ctx: ExecutionContext = createExecutionContext(deps);

    // 3. Extract input
    const input = (request.body ?? {}) as Record<string, unknown>;

    const authz = evaluateAccess(capability.access, ctx.auth);
    if (!authz.allowed) {
      const err = ctx.errors.forbidden(authz.reason ?? 'Access denied', {
        capability: canonicalName,
      });
      reply.raw.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      reply.raw.write(`data: ${JSON.stringify(errorToSsePayload(err))}\n\n`);
      reply.raw.end();
      return;
    }
    const parsed = capability.input.safeParse(input);
    if (!parsed.success) {
      const err = ctx.errors.validation('Invalid input', { capability: canonicalName });
      reply.raw.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      reply.raw.write(`data: ${JSON.stringify(errorToSsePayload(err))}\n\n`);
      reply.raw.end();
      return;
    }

    // 4. Set SSE headers & wire disconnect/backpressure handling
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });

    const disconnectController = abortOnDisconnect ? new AbortController() : undefined;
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
      ctx.signal = disconnectController?.signal;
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
        const payload = unknownErrorToSsePayload(err);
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
  });
}

function resolveRequestCorrelationId(
  headers: Record<string, string | string[] | undefined>,
): string | undefined {
  for (const key of ['x-correlation-id', 'x-request-id']) {
    const value = headers[key];
    if (typeof value === 'string' && value.length > 0) {
      return value;
    }
  }
  return undefined;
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

type QueryCoercionKind = 'number' | 'boolean';

const EMPTY_QUERY_COERCION_MAP: ReadonlyMap<string, QueryCoercionKind> = new Map();

/** Precompute top-level query field coercion kinds once at route registration. */
function buildQueryCoercionMap(
  schema: z.ZodTypeAny,
): ReadonlyMap<string, QueryCoercionKind> | null {
  const shape = getSchemaShape(schema);
  if (!shape) return null;

  let map: Map<string, QueryCoercionKind> | null = null;
  for (const [key, fieldSchema] of Object.entries(shape)) {
    const expectedType = getExpectedType(fieldSchema);
    if (expectedType === 'number' || expectedType === 'boolean') {
      if (!map) map = new Map();
      map.set(key, expectedType);
    }
  }
  return map ?? EMPTY_QUERY_COERCION_MAP;
}

/**
 * Coerce query-string values (always strings) to the types expected by the Zod schema
 * using a precomputed field-type map.
 */
function coerceQueryParamsWithMap(
  query: unknown,
  coercionMap: ReadonlyMap<string, QueryCoercionKind> | null,
): Record<string, unknown> {
  const raw = (query ?? {}) as Record<string, unknown>;
  if (!coercionMap) return raw;

  const copy: Record<string, unknown> = {};
  if (coercionMap.size === 0) {
    for (const key in raw) {
      if (!Object.hasOwn(raw, key)) continue;
      copy[key] = raw[key];
    }
    return copy;
  }

  for (const key in raw) {
    if (!Object.hasOwn(raw, key)) continue;
    const value = raw[key];
    if (typeof value !== 'string') {
      copy[key] = value;
      continue;
    }
    const expectedType = coercionMap.get(key);
    if (expectedType === 'number') {
      const n = Number(value);
      copy[key] = Number.isNaN(n) ? value : n;
    } else if (expectedType === 'boolean') {
      copy[key] = value === 'true' ? true : value === 'false' ? false : value;
    } else {
      copy[key] = value;
    }
  }
  return copy;
}

/** Unwrap ZodOptional / ZodDefault / ZodNullable to find the inner type name. */
function getExpectedType(field: z.ZodTypeAny | undefined): string | undefined {
  if (!field) return undefined;
  const typeName = (field as any)._def?.typeName as string | undefined;
  if (typeName === 'ZodNumber') return 'number';
  if (typeName === 'ZodBoolean') return 'boolean';
  if (typeName === 'ZodOptional' || typeName === 'ZodDefault' || typeName === 'ZodNullable') {
    return getExpectedType((field as any)._def?.innerType);
  }
  return typeName;
}

/** Extract the shape from a ZodObject, unwrapping ZodEffects if needed. */
function getSchemaShape(schema: z.ZodTypeAny): Record<string, z.ZodTypeAny> | undefined {
  const def = (schema as any)._def;
  if (!def) return undefined;
  if (def.typeName === 'ZodObject') return def.shape?.() ?? def.shape;
  if (def.typeName === 'ZodEffects') return getSchemaShape(def.schema);
  return undefined;
}
