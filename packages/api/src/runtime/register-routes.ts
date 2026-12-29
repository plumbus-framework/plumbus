import {
  assertTransactionalIdempotency,
  buildAuthenticationRequest,
  capabilityIdempotencyTtlMs,
  createExecutionContext,
  evaluateAccess,
  executeCapability,
  executeIdempotent,
  isApiExposed,
  type ApiExposureConfig,
  type AuthContext,
  type CapabilityContract,
  type RouteGeneratorConfig,
} from '@plumbus/core';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ApiManifestError } from '../errors.js';
import { apiVersionFromManifest, joinApiPath } from '../manifest/api-version.js';
import { requiredApiScopes } from '../manifest/scopes.js';
import { buildDefaultManifest } from '../manifest/default-manifest.js';
import {
  mergePathParamsIntoInput,
  PathParamCollisionError,
  toFastifyPath,
} from '../manifest/path-params.js';
import { resolveExposure } from '../manifest/resolve.js';
import type { ApiManifest, ApiManifestEntry } from '../manifest/types.js';
import {
  buildSuccessEnvelope,
  mapAuthenticationUnavailable,
  mapCoreError,
  mapCsrfFailed,
  mapMissingScope,
  mapTenantBoundaryViolation,
  mapUnauthenticated,
  mapUnknownError,
  toPlumbusErrorLike,
  type ApiErrorEnvelope,
} from './envelope.js';
import {
  createInMemoryIdempotencyStore,
  isAnonymousIdempotencyPrincipal,
  parseIdempotencyTtl,
  type IdempotencyStore,
} from './idempotency.js';
import { coerceQueryParams } from './coerce-query.js';
import { collectExplicitTenantViolations } from './tenant-boundary.js';
import {
  buildTestEnvelope,
  FixtureReadError,
  FixtureSchemaMismatchError,
  isTestIntent,
  resolveTestMode,
  runSafeReply,
} from './test-intent.js';

export interface RegisterApiRoutesOpts {
  manifest?: ApiManifest;
  /** Allow ?intent=test in addition to the header. Default false. */
  allowQueryIntent?: boolean;
  /** App root for resolving test fixtures. Default process.cwd(). */
  appRoot?: string;
  /**
   * Store for `Idempotency-Key` claims. Default: a process-local in-memory store (24h TTL,
   * 10 000 entries). It is not shared across instances and is lost on restart; pass a
   * durable shared store (`createPostgresIdempotencyStore(db)` from `@plumbus/core`) in
   * multi-instance production deployments, and the same store to the MCP server so a key
   * is honored across transports.
   */
  idempotencyStore?: IdempotencyStore;
  /**
   * Refuse to register `action` capabilities exposed over `GET` (throws `ApiManifestError`
   * with code `api.register.action-over-get`). Default false: such routes are registered
   * and a warning is logged, because cookie CSRF protection does not cover `GET`.
   */
  rejectActionsOverGet?: boolean;
}

let inMemoryIdempotencyProductionWarned = false;

function isProductionEnvironment(): boolean {
  const env = process.env.PLUMBUS_ENV || process.env.NODE_ENV;
  return env === 'production';
}

/** Test hook: reset the one-time in-memory idempotency production warning. */
export function resetIdempotencyWarningForTests(): void {
  inMemoryIdempotencyProductionWarned = false;
}

function warnInMemoryIdempotencyInProduction(app: FastifyInstance, operationIds: string[]): void {
  if (inMemoryIdempotencyProductionWarned || !isProductionEnvironment()) {
    return;
  }
  inMemoryIdempotencyProductionWarned = true;
  app.log.warn(
    { operationIds },
    '[@plumbus/api] Idempotency-Key routes use the default in-memory idempotency store in production. ' +
      'Records are process-local and lost on restart, so duplicate requests can execute twice across ' +
      'restarts or instances. Pass a shared durable store: registerApiRoutes(app, routeConfig, ' +
      'capabilities, { idempotencyStore }).',
  );
}

/** Default HTTP header carrying the idempotency key. */
const DEFAULT_IDEMPOTENCY_HEADER = 'Idempotency-Key';

/**
 * Shared global symbol recognized by `@plumbus/core`'s `executeCapability` and
 * `executeIdempotent` to avoid re-running `input.safeParse` and `evaluateAccess`
 * when the HTTP route handler already performed both checks on the same request.
 * Older core versions ignore this symbol and fall back seamlessly.
 */
const PREVALIDATED_EXECUTION = Symbol.for('plumbus.execution.prevalidated');

interface HttpIdempotency {
  header: string;
  required: boolean;
  ttlMs?: number;
}

/**
 * HTTP idempotency for one route, or `undefined` when the route ignores keys.
 *
 * - `api.idempotency.required: true` — the route requires a key (as in 0.3.1).
 * - `api.idempotency.required: false` — the key is ignored, as in 0.3.1, unless the
 *   capability declares an `idempotency` policy; then a key that is sent is honored per that
 *   policy (the route still does not require one).
 * - No `api.idempotency` — the capability policy, when there is one.
 *
 * `api.idempotency` sets the header name (default `Idempotency-Key`); the TTL comes from
 * `api.idempotency.ttl`, else the policy.
 */
function resolveHttpIdempotency(
  cap: CapabilityContract,
  resolved: ApiExposureConfig,
): HttpIdempotency | undefined {
  const policyTtlMs = capabilityIdempotencyTtlMs(cap);
  const api = resolved.idempotency;
  if (api !== undefined && (api.required || cap.idempotency !== undefined)) {
    const apiTtlMs = api.ttl !== undefined ? parseIdempotencyTtl(api.ttl) : undefined;
    const ttlMs = apiTtlMs ?? policyTtlMs;
    return {
      header: api.header.length > 0 ? api.header : DEFAULT_IDEMPOTENCY_HEADER,
      required: api.required,
      ...(ttlMs !== undefined ? { ttlMs } : {}),
    };
  }
  if (api !== undefined) return undefined;
  if (cap.idempotency !== undefined) {
    return {
      header: DEFAULT_IDEMPOTENCY_HEADER,
      required: cap.idempotency.mode === 'required',
      ...(policyTtlMs !== undefined ? { ttlMs: policyTtlMs } : {}),
    };
  }
  return undefined;
}

function checkActionsOverGet(
  app: FastifyInstance,
  routes: { capability: string; operationId: string; path: string }[],
  reject: boolean,
): void {
  if (routes.length === 0) {
    return;
  }
  const names = routes.map((r) => `GET ${r.path} (${r.capability}, ${r.operationId})`);
  if (reject) {
    throw new ApiManifestError(
      `Action capabilities must not be exposed via GET (rejectActionsOverGet): ${names.join('; ')}`,
      'api.register.action-over-get',
    );
  }
  app.log.warn(
    { routes: names },
    '[@plumbus/api] Action capabilities are exposed via GET. Cookie CSRF protection only covers ' +
      'POST/PUT/PATCH/DELETE, so a cross-site link or image can trigger these actions with the ' +
      "visitor's session cookie. Expose actions with POST/PATCH/PUT/DELETE, or pass " +
      '`rejectActionsOverGet: true` to registerApiRoutes to refuse them.',
  );
}

function indexManifestEntries(manifest: ApiManifest): Map<string, ApiManifestEntry> {
  const byCapability = new Map<string, ApiManifestEntry>();
  for (const entry of manifest.expose) {
    if (!byCapability.has(entry.capability)) {
      byCapability.set(entry.capability, entry);
    }
  }
  return byCapability;
}

function registerMethod(
  app: FastifyInstance,
  method: string,
  path: string,
  handler: (req: FastifyRequest, reply: FastifyReply) => Promise<void>,
): void {
  const fastifyPath = toFastifyPath(path);
  switch (method) {
    case 'GET':
      app.get(fastifyPath, handler);
      break;
    case 'POST':
      app.post(fastifyPath, handler);
      break;
    case 'PATCH':
      app.patch(fastifyPath, handler);
      break;
    case 'PUT':
      app.put(fastifyPath, handler);
      break;
    case 'DELETE':
      app.delete(fastifyPath, handler);
      break;
    default:
      break;
  }
}

function anonymousAuth(): AuthContext {
  return {
    userId: undefined,
    roles: [],
    scopes: [],
    provider: 'anonymous',
  };
}

async function resolvePartnerAuth(
  request: FastifyRequest,
  reply: FastifyReply,
  routeConfig: RouteGeneratorConfig,
  isPublic: boolean,
  requestId: string,
  apiVersion: string,
): Promise<
  { ok: true; auth: AuthContext } | { ok: false; status: number; body: ApiErrorEnvelope }
> {
  if (!routeConfig.requestAuthenticator) {
    const authHeader = request.headers.authorization;
    const hasAuthHeader = typeof authHeader === 'string' && authHeader.length > 0;

    let auth: Awaited<ReturnType<RouteGeneratorConfig['authAdapter']['authenticate']>>;
    try {
      auth = await routeConfig.authAdapter.authenticate(authHeader);
    } catch {
      return { ok: false, ...mapUnauthenticated(requestId, apiVersion) };
    }

    if (hasAuthHeader && auth === null) {
      return { ok: false, ...mapUnauthenticated(requestId, apiVersion) };
    }

    if (!isPublic && !auth?.userId) {
      return { ok: false, ...mapUnauthenticated(requestId, apiVersion) };
    }

    return { ok: true, auth: auth ?? anonymousAuth() };
  }

  const authResult = await routeConfig.requestAuthenticator.authenticate(
    buildAuthenticationRequest(request),
  );

  if (authResult.status === 'authenticated') {
    return { ok: true, auth: authResult.auth };
  }

  if (authResult.status === 'anonymous') {
    if (authResult.clearCookieHeader) {
      reply.header('set-cookie', authResult.clearCookieHeader);
    }
    if (!isPublic) {
      return { ok: false, ...mapUnauthenticated(requestId, apiVersion) };
    }
    return { ok: true, auth: anonymousAuth() };
  }

  if (authResult.status === 'invalid' && authResult.code === 'csrf_failed') {
    return { ok: false, ...mapCsrfFailed(requestId, apiVersion) };
  }

  if (authResult.status === 'unavailable') {
    return { ok: false, ...mapAuthenticationUnavailable(requestId, apiVersion) };
  }

  return { ok: false, ...mapUnauthenticated(requestId, apiVersion) };
}

export function registerApiRoutes(
  app: FastifyInstance,
  routeConfig: RouteGeneratorConfig,
  capabilities: CapabilityContract[],
  opts?: RegisterApiRoutesOpts,
): void {
  const manifest = opts?.manifest ?? buildDefaultManifest(capabilities);
  const allowQueryIntent = opts?.allowQueryIntent ?? false;
  const appRoot = opts?.appRoot ?? process.cwd();
  const idempotencyStore = opts?.idempotencyStore ?? createInMemoryIdempotencyStore();
  const apiVersion = apiVersionFromManifest(manifest);

  const manifestEntries = indexManifestEntries(manifest);
  const routes = capabilities.filter(isApiExposed).map((cap) => {
    const resolved = resolveExposure(cap, manifestEntries.get(`${cap.domain}.${cap.name}`));
    return {
      cap,
      resolved,
      idempotency: resolveHttpIdempotency(cap, resolved),
      fullPath: joinApiPath(manifest.basePath, resolved.path),
    };
  });

  checkActionsOverGet(
    app,
    routes
      .filter((r) => r.resolved.method === 'GET' && r.cap.kind === 'action')
      .map((r) => ({
        capability: `${r.cap.domain}.${r.cap.name}`,
        operationId: r.resolved.operationId,
        path: r.fullPath,
      })),
    opts?.rejectActionsOverGet === true,
  );

  assertTransactionalIdempotency(
    routes.filter((r) => r.idempotency !== undefined).map((r) => r.cap),
    opts?.idempotencyStore,
  );
  if (opts?.idempotencyStore === undefined) {
    const idempotentOps = routes
      .filter((r) => r.idempotency !== undefined)
      .map((r) => r.resolved.operationId);
    if (idempotentOps.length > 0) {
      warnInMemoryIdempotencyInProduction(app, idempotentOps);
    }
  }

  for (const { cap, resolved, idempotency, fullPath } of routes) {
    const isPublic = cap.access?.public === true;
    const bypassTenantScope = cap.access?.tenantScoped === false;
    const apiScopes = requiredApiScopes(resolved.auth?.scopes, cap.access?.scopes);
    const idemHeaderName = idempotency?.header.toLowerCase();

    const handler = async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
      const requestId = crypto.randomUUID();

      try {
        const headers = request.headers as Record<string, string | string[] | undefined>;
        const query = (request.query ?? {}) as Record<string, unknown>;

        const authResolved = await resolvePartnerAuth(
          request,
          reply,
          routeConfig,
          isPublic,
          requestId,
          apiVersion,
        );
        if (!authResolved.ok) {
          return reply.status(authResolved.status).send(authResolved.body);
        }
        const authContext = authResolved.auth;

        const deps = routeConfig.createDependencies(authContext, { bypassTenantScope });
        deps.request = {
          sourceIp: request.ip,
          userAgent: request.headers['user-agent'],
        };
        const ctx = createExecutionContext(deps);

        const pathParams = (request.params ?? {}) as Record<string, unknown>;
        const bodyOrQuery =
          resolved.method === 'GET' ? coerceQueryParams(request.query, cap.input) : request.body;

        const tenantViolations = collectExplicitTenantViolations(manifest, pathParams, bodyOrQuery);
        if (tenantViolations.length > 0) {
          const mapped = mapTenantBoundaryViolation(tenantViolations, requestId, apiVersion);
          return reply.status(mapped.status).send(mapped.body);
        }

        if (apiScopes.length > 0) {
          const missing = apiScopes.filter((s) => !ctx.auth.scopes.includes(s));
          if (missing.length > 0) {
            const mapped = mapMissingScope(missing, requestId, apiVersion);
            return reply.status(mapped.status).send(mapped.body);
          }
        }

        const authz = evaluateAccess(cap.access, ctx.auth);
        if (!authz.allowed) {
          const err = ctx.errors.forbidden(authz.reason ?? 'Access denied', {
            capability: cap.name,
          });
          const mapped = mapCoreError(err, requestId, apiVersion);
          return reply.status(mapped.status).send(mapped.body);
        }

        let rawInput: unknown;
        try {
          rawInput = mergePathParamsIntoInput(pathParams, bodyOrQuery);
        } catch (err) {
          if (err instanceof PathParamCollisionError) {
            const validationErr = ctx.errors.validation(err.message, { capability: cap.name });
            const mapped = mapCoreError(validationErr, requestId, apiVersion);
            return reply.status(mapped.status).send(mapped.body);
          }
          throw err;
        }

        const parsed = cap.input.safeParse(rawInput);
        if (!parsed.success) {
          const validationErr = ctx.errors.validation('Invalid input', {
            capability: cap.name,
            issues: parsed.error.issues,
          });
          const mapped = mapCoreError(validationErr, requestId, apiVersion);
          return reply.status(mapped.status).send(mapped.body);
        }

        const testRequested = isTestIntent(headers, query, allowQueryIntent);

        if (testRequested) {
          if (isPublic && resolved.test?.enabled === true) {
            return reply.status(400).send({
              ok: false,
              error: {
                code: 'test_intent_not_supported',
                message: 'Test intent is not supported for public endpoints',
                requestId,
              },
              meta: { apiVersion },
            });
          }

          if (!ctx.auth.userId) {
            const mapped = mapUnauthenticated(requestId, apiVersion);
            return reply.status(mapped.status).send(mapped.body);
          }

          if (resolved.test?.enabled !== true) {
            return reply.status(400).send({
              ok: false,
              error: {
                code: 'test_intent_not_supported',
                message: 'Test intent is not supported for this endpoint',
                requestId,
              },
              meta: { apiVersion },
            });
          }

          const mode = resolveTestMode(resolved.test, headers);
          if (!mode) {
            return reply.status(400).send({
              ok: false,
              error: {
                code: 'test_intent_not_supported',
                message: 'No test mode configured',
                requestId,
              },
              meta: { apiVersion },
            });
          }

          await ctx.audit.record(`api.${resolved.operationId}.test`, {
            mode,
            requestId,
          });

          if (mode === 'validate-only') {
            return reply
              .status(200)
              .send(buildTestEnvelope({ valid: true }, mode, requestId, apiVersion, {}));
          }

          try {
            const safe = await runSafeReply(cap, appRoot, resolved.test.safeReply?.fixture);
            return reply.status(200).send(
              buildTestEnvelope(safe.data, mode, requestId, apiVersion, {
                source: safe.source,
                scenario: safe.scenario,
              }),
            );
          } catch (err) {
            if (err instanceof FixtureSchemaMismatchError) {
              const internal = ctx.errors.internal(err.message);
              const mapped = mapCoreError(internal, requestId, apiVersion);
              return reply.status(mapped.status).send(mapped.body);
            }
            if (err instanceof FixtureReadError) {
              const notFound = ctx.errors.notFound(err.message);
              const mapped = mapCoreError(notFound, requestId, apiVersion);
              return reply.status(mapped.status).send(mapped.body);
            }
            throw err;
          }
        }

        const idemHeaderValue =
          idemHeaderName !== undefined ? request.headers[idemHeaderName] : undefined;
        const idemKey =
          typeof idemHeaderValue === 'string' && idemHeaderValue.length > 0
            ? idemHeaderValue
            : undefined;
        if (idempotency?.required === true && idemKey === undefined) {
          return reply.status(400).send({
            ok: false,
            error: {
              code: 'validation_failed',
              message: `Missing required header: ${idempotency.header}`,
              requestId,
            },
            meta: { apiVersion },
          });
        }

        // Keys are scoped to a principal, so anonymous callers cannot use them. On a route
        // that requires a key that is a 401 (as in 0.3.1); on an optional route the key is
        // ignored and the call runs normally, so public routes keep working for clients
        // that always send the header.
        const anonymousCaller = isAnonymousIdempotencyPrincipal({
          userId: ctx.auth.userId,
          tenantId: ctx.auth.tenantId,
        });
        if (idempotency?.required === true && anonymousCaller) {
          const mapped = mapUnauthenticated(requestId, apiVersion);
          return reply.status(mapped.status).send(mapped.body);
        }

        if (idempotency !== undefined && idemKey !== undefined && !anonymousCaller) {
          // Both `evaluateAccess(cap.access, ctx.auth)` and `cap.input.safeParse(rawInput)`
          // have already succeeded above. Forward the validated input & hash data via
          // `PREVALIDATED_EXECUTION` so `executeIdempotent` and `executeCapability` do not
          // re-run Zod parsing or access checks; `hashInput: rawInput` remains set as a
          // seamless fallback if paired with an older `@plumbus/core` runtime.
          const idemOptions = {
            key: idemKey,
            store: idempotencyStore,
            hashInput: rawInput,
            ...(idempotency.ttlMs !== undefined ? { ttlMs: idempotency.ttlMs } : {}),
          };
          (idemOptions as Record<symbol, unknown>)[PREVALIDATED_EXECUTION] = {
            capability: cap,
            auth: ctx.auth,
            input: parsed.data,
            hasInput: true,
            hashData: parsed.data,
            hasHashData: true,
            accessAllowed: true,
          };
          const idemResult = await executeIdempotent(cap, ctx, parsed.data, idemOptions);
          if (!idemResult.success) {
            const mapped = mapCoreError(idemResult.error, requestId, apiVersion);
            return reply.status(mapped.status).send(mapped.body);
          }
          if (!idemResult.replayed) {
            await ctx.audit.record(`api.${resolved.operationId}`, { requestId, live: true });
          }
          return reply
            .status(200)
            .send(buildSuccessEnvelope(idemResult.data, requestId, apiVersion));
        }

        const execOptions: Record<symbol, unknown> = {
          [PREVALIDATED_EXECUTION]: {
            capability: cap,
            auth: ctx.auth,
            input: parsed.data,
            hasInput: true,
            accessAllowed: true,
          },
        };
        const result = await executeCapability(cap, ctx, parsed.data, execOptions);
        if (result.success) {
          await ctx.audit.record(`api.${resolved.operationId}`, { requestId, live: true });
          return reply.status(200).send(buildSuccessEnvelope(result.data, requestId, apiVersion));
        }

        const plumbusErr = toPlumbusErrorLike(result.error);
        if (plumbusErr) {
          const mapped = mapCoreError(plumbusErr, requestId, apiVersion);
          return reply.status(mapped.status).send(mapped.body);
        }
        const unknown = mapUnknownError(requestId, apiVersion);
        return reply.status(unknown.status).send(unknown.body);
      } catch {
        const unknown = mapUnknownError(requestId, apiVersion);
        return reply.status(unknown.status).send(unknown.body);
      }
    };

    registerMethod(app, resolved.method, fullPath, handler);
  }
}
