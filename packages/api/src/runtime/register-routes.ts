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
import {
  mergePathParamsIntoInput,
  PathParamCollisionError,
  toFastifyPath,
} from '../manifest/path-params.js';
import {
  ApiMethodSchema,
  buildDefaultManifest,
  indexManifestEntries,
  resolveExposure,
  type ApiManifest,
} from '../manifest/index.js';
import {
  buildErrorResponse,
  buildSuccessEnvelope,
  mapAuthenticationUnavailable,
  mapCoreError,
  mapCsrfFailed,
  mapMissingScope,
  mapTenantBoundaryViolation,
  mapUnauthenticated,
  mapUnknownError,
  type ApiErrorCode,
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

/**
 * `cap` with an input schema that answers with the route's own parse of this request, so
 * execution does not run transforms and generated defaults a second time.
 */
function withParsedInput(cap: CapabilityContract, parsed: unknown): CapabilityContract {
  const input = Object.create(cap.input, { safeParse: { value: () => parsed } });
  return Object.freeze({ ...cap, input });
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
      const sendError = (code: ApiErrorCode, message: string) => {
        const { status, body } = buildErrorResponse(code, message, requestId, apiVersion);
        return reply.status(status).send(body);
      };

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

        if (apiScopes.some((scope) => !ctx.auth.scopes.includes(scope))) {
          const mapped = mapMissingScope(requestId, apiVersion);
          return reply.status(mapped.status).send(mapped.body);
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

        // Refuse invalid input before anything else: it is not a run of the capability, so it is
        // not audited, and it is reported ahead of a missing idempotency key.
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
            return sendError(
              'test_intent_not_supported',
              'Test intent is not supported for public endpoints',
            );
          }

          if (!ctx.auth.userId) {
            const mapped = mapUnauthenticated(requestId, apiVersion);
            return reply.status(mapped.status).send(mapped.body);
          }

          if (resolved.test?.enabled !== true) {
            return sendError(
              'test_intent_not_supported',
              'Test intent is not supported for this endpoint',
            );
          }

          const mode = resolveTestMode(resolved.test, headers);
          if (!mode) {
            return sendError('test_intent_not_supported', 'No test mode configured');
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
          return sendError('validation_failed', `Missing required header: ${idempotency.header}`);
        }

        // Keys are scoped to a principal, so anonymous callers cannot use them. On a route
        // that requires a key that is a 401 (as in 0.3.1); on an optional route the key is
        // ignored and the call runs normally, so public routes keep working for clients
        // that always send the header.
        const anonymousCaller = isAnonymousIdempotencyPrincipal(ctx.auth);
        if (idempotency?.required === true && anonymousCaller) {
          const mapped = mapUnauthenticated(requestId, apiVersion);
          return reply.status(mapped.status).send(mapped.body);
        }

        if (idempotency !== undefined && idemKey !== undefined && !anonymousCaller) {
          const idemResult = await executeIdempotent(withParsedInput(cap, parsed), ctx, rawInput, {
            key: idemKey,
            store: idempotencyStore,
            ...(idempotency.ttlMs !== undefined ? { ttlMs: idempotency.ttlMs } : {}),
          });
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

        const result = await executeCapability(withParsedInput(cap, parsed), ctx, rawInput);
        if (result.success) {
          await ctx.audit.record(`api.${resolved.operationId}`, { requestId, live: true });
          return reply.status(200).send(buildSuccessEnvelope(result.data, requestId, apiVersion));
        }

        const mapped = mapCoreError(result.error, requestId, apiVersion);
        return reply.status(mapped.status).send(mapped.body);
      } catch {
        const unknown = mapUnknownError(requestId, apiVersion);
        return reply.status(unknown.status).send(unknown.body);
      }
    };

    // Programmatic manifests can bypass parsing. Ignore unsupported methods as before.
    if (ApiMethodSchema.safeParse(resolved.method).success) {
      app.route({ method: resolved.method, url: toFastifyPath(fullPath), handler });
    }
  }
}
