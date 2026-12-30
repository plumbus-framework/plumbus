import {
  type ApiExposureConfig,
  type AuthContext,
  authorizeCapability,
  assertTransactionalIdempotency,
  buildAuthenticationRequest,
  type CapabilityContract,
  capabilityIdempotencyTtlMs,
  evaluateAccess,
  executeCapability,
  executeIdempotent,
  executeIdempotently,
  isApiExposed,
  type RouteGeneratorConfig,
  safeParseBounded,
} from '@plumbus/core';
import * as plumbusCore from '@plumbus/core';
import { createExecutionContext } from '@plumbus/core/runtime';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ApiManifestError } from '../errors.js';
import { apiVersionFromManifest, joinApiPath } from '../manifest/api-version.js';
import { buildDefaultManifest } from '../manifest/default-manifest.js';
import {
  mergePathParamsIntoInput,
  PathParamCollisionError,
  toFastifyPath,
} from '../manifest/path-params.js';
import { resolveExposure } from '../manifest/resolve.js';
import { requiredApiScopes } from '../manifest/scopes.js';
import type { ApiManifest, ApiManifestEntry } from '../manifest/types.js';
import { isStreamedOutput } from '../openapi/generate.js';
import { coerceQueryParams } from './coerce-query.js';
import {
  type ApiErrorEnvelope,
  buildSuccessEnvelope,
  mapAuthenticationUnavailable,
  mapCoreError,
  mapCsrfFailed,
  mapMissingScope,
  mapTenantBoundaryViolation,
  mapUnauthenticated,
  mapUnknownError,
  toPlumbusErrorLike,
} from './envelope.js';
import {
  buildIdempotencyStoreKey,
  createInMemoryIdempotencyStore,
  hashPayload,
  type IdempotencyPrincipal,
  type IdempotencyStore,
  type IdempotencyStoreOptions,
  isAnonymousIdempotencyPrincipal,
  isInMemoryIdempotencyStore,
  PayloadTooDeepError,
  parseIdempotencyTtl,
} from './idempotency.js';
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
   * Where `Idempotency-Key` records are kept. Default: the store the core server uses
   * (`routeConfig.idempotencyStore`, e.g. the database store exported from `app/server.ts`),
   * else a process-local in-memory store (24h TTL, 10 000 entries; production and staging
   * warn about it). Pass a durable shared store in multi-instance production deployments,
   * and the same store to the MCP server so a key is honored across transports.
   */
  idempotencyStore?: IdempotencyStore;
  /**
   * Refuse to register `action` and `job` capabilities exposed over `GET`: registration throws
   * `ApiManifestError` with code `api.register.action-over-get`, because cookie CSRF protection
   * does not cover `GET` and a cross-site link could trigger them. Default true. `false` registers
   * such routes and only logs a warning (the pre-0.9 behaviour).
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
      `Action and job capabilities must not be exposed via GET (rejectActionsOverGet): ${names.join('; ')}`,
      'api.register.action-over-get',
    );
  }
  app.log.warn(
    { routes: names },
    '[@plumbus/api] Action or job capabilities are exposed via GET (rejectActionsOverGet: false). ' +
      'Cookie CSRF protection only covers POST/PUT/PATCH/DELETE, so a cross-site link or image ' +
      "can trigger them with the visitor's session cookie. Expose them with POST/PATCH/PUT/DELETE " +
      'and remove `rejectActionsOverGet: false`.',
  );
}

function isDeployedEnvironment(): boolean {
  const environment = process.env.PLUMBUS_ENV || process.env.NODE_ENV;
  return environment === 'production' || environment === 'staging';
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
  const idempotencyStore =
    opts?.idempotencyStore ?? routeConfig.idempotencyStore ?? createInMemoryIdempotencyStore();
  const apiVersion = apiVersionFromManifest(manifest);
  const exposeRequestIds =
    (routeConfig as { requestIds?: { expose?: boolean } }).requestIds?.expose === true;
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

  // A streamed answer or an uploaded body cannot be stored and replayed, so an idempotent route
  // cannot serve one; an upload needs a method with a body.
  for (const { cap, resolved, idempotency } of routes) {
    if (idempotency?.required === true && isStreamedOutput(cap)) {
      throw new ApiManifestError(
        `Operation "${resolved.operationId}" answers with a streamed body and cannot require idempotency`,
      );
    }
    if (uploadFieldName(cap) !== undefined) {
      if (idempotency?.required === true) {
        throw new ApiManifestError(
          `Operation "${resolved.operationId}" takes an upload and cannot require idempotency`,
        );
      }
      if (resolved.method === 'GET' || resolved.method === 'DELETE') {
        throw new ApiManifestError(
          `Operation "${resolved.operationId}" takes an upload and needs POST, PUT or PATCH`,
        );
      }
    }
  }

  checkActionsOverGet(
    app,
    routes
      .filter(
        (r) => r.resolved.method === 'GET' && (r.cap.kind === 'action' || r.cap.kind === 'job'),
      )
      .map((r) => ({
        capability: `${r.cap.domain}.${r.cap.name}`,
        operationId: r.resolved.operationId,
        path: r.fullPath,
      })),
    opts?.rejectActionsOverGet !== false,
  );

  const keyed = routes.filter((r) => r.idempotency !== undefined);
  assertTransactionalIdempotency(
    keyed.map((r) => r.cap),
    idempotencyStore,
  );
  const idempotentOps = keyed.map((r) => r.resolved.operationId);
  if (idempotentOps.length > 0) {
    if (opts?.idempotencyStore === undefined && routeConfig.idempotencyStore === undefined) {
      warnInMemoryIdempotencyInProduction(app, idempotentOps);
    }
    if (
      (idempotencyStore.kind === 'memory' || isInMemoryIdempotencyStore(idempotencyStore)) &&
      isDeployedEnvironment()
    ) {
      console.warn(
        '[plumbus/api] Idempotency-Key records are kept in process memory: a retry that reaches another process, or arrives after a restart, runs the request again. Pass a database store (createDatabaseIdempotencyStore) to createServer or registerApiRoutes.',
      );
    }
  }

  for (const { cap, resolved, idempotency, fullPath } of routes) {
    const upload = uploadRouteOf(cap);
    const isPublic = cap.access?.public === true;
    const bypassTenantScope = cap.access?.tenantScoped === false;
    const apiScopes = requiredApiScopes(resolved.auth?.scopes, cap.access?.scopes);
    const idemHeaderName = idempotency?.header.toLowerCase();

    const handler = async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
      // `requestIds.expose` on the route config (core `createServer({ requestIds })`): the envelope,
      // the `x-request-id` header and the audit row share one id. Off: a fresh envelope id, as before.
      const requestId = exposeRequestIds ? partnerRequestIdOf(request) : crypto.randomUUID();
      if (exposeRequestIds) reply.header('x-request-id', requestId);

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
        // The envelope's requestId is the audit row's correlationId, so support finds the request.
        if (exposeRequestIds) deps.correlationId = requestId;
        deps.request = {
          sourceIp: request.ip,
          userAgent: request.headers['user-agent'],
        };
        const ctx = createExecutionContext(deps);

        const pathParams = (request.params ?? {}) as Record<string, unknown>;
        // An upload (`streamedUploadInput`): the body is the bytes; the other fields come from
        // the `x-plumbus-input` header or the query string.
        let uploadBody: { readonly consumed: boolean } | undefined;
        let uploadFields: Record<string, unknown> | undefined;
        if (upload) {
          try {
            uploadFields = upload.fields(headers, () =>
              coerceQueryParams(request.query, cap.input),
            );
          } catch (err) {
            const plumbusErr = toPlumbusErrorLike(err);
            const mapped = plumbusErr
              ? mapCoreError(plumbusErr, requestId, apiVersion)
              : mapUnknownError(requestId, apiVersion);
            return reply.status(mapped.status).send(mapped.body);
          }
          uploadBody = upload.body(request);
          const body = uploadBody;
          reply.raw.once?.('finish', () => {
            if (!body.consumed) request.raw.destroy();
          });
        }
        const bodyOrQuery = uploadFields
          ? uploadFields
          : resolved.method === 'GET'
            ? coerceQueryParams(request.query, cap.input)
            : request.body;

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

        if (upload && uploadBody && rawInput && typeof rawInput === 'object') {
          rawInput = { ...(rawInput as Record<string, unknown>), [upload.field]: uploadBody };
        }

        const testRequested = isTestIntent(headers, query, allowQueryIntent);

        if (testRequested) {
          const parsed = safeParseBounded(cap.input, rawInput);
          if (!parsed.success) {
            const validationErr = ctx.errors.validation('Invalid input', {
              capability: cap.name,
              issues: parsed.error.issues,
            });
            const mapped = mapCoreError(validationErr, requestId, apiVersion);
            return reply.status(mapped.status).send(mapped.body);
          }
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

        // Keys are scoped to a principal with a user id, so callers without one cannot hold them
        // (`operation:tenant::key` would let callers share a claim and replay each other's result).
        // On a route that requires a key that is a 401; on an optional route the key is ignored
        // and the call runs normally, so public routes keep working for clients that always send
        // the header.
        const principal: IdempotencyPrincipal = {
          userId: ctx.auth.userId,
          tenantId: ctx.auth.tenantId,
        };
        const anonymousCaller = !ctx.auth.userId || isAnonymousIdempotencyPrincipal(principal);
        if (idempotency?.required === true && anonymousCaller) {
          const mapped = mapUnauthenticated(requestId, apiVersion);
          return reply.status(mapped.status).send(mapped.body);
        }

        if (idempotency !== undefined && idemKey !== undefined && !anonymousCaller) {
          // Parsed once per request: transforms and generated defaults do not run again for the
          // payload hash, the execution or the authorization of a replay.
          const parsed = safeParseBounded(cap.input, rawInput);
          const parsedCap = withParsedInput(cap, parsed);
          if (cap.idempotency !== undefined) {
            // Capability-level idempotency policy: share keys and replay semantics across
            // HTTP, MCP and in-process callers via `executeIdempotent`.
            const idemResult = await executeIdempotent(parsedCap, ctx, rawInput, {
              key: idemKey,
              store: idempotencyStore,
              ...(idempotency.ttlMs !== undefined ? { ttlMs: idempotency.ttlMs } : {}),
              // Partner routes run on the control plane (`createDependencies`): a database
              // idempotency store keeps the key there, as on the route-level path below.
              storeOptions: { database: routeConfig.db, plane: 'spine' },
            });
            if (!idemResult.success) {
              const mapped = mapCoreError(idemResult.error, requestId, apiVersion);
              return reply.status(mapped.status).send(mapped.body);
            }
            if (idemResult.replayed) {
              // Run current input-aware authorization before disclosing a stored result.
              const authorized = await authorizeCapability(
                cap,
                ctx,
                parsed.success ? parsed.data : rawInput,
              );
              if (!authorized.success) {
                const mapped = mapCoreError(authorized.error, requestId, apiVersion);
                return reply.status(mapped.status).send(mapped.body);
              }
            } else {
              await ctx.audit.record(`api.${resolved.operationId}`, { requestId, live: true });
            }
            return reply
              .status(200)
              .send(buildSuccessEnvelope(idemResult.data, requestId, apiVersion));
          }

          if (!parsed.success) {
            const validationErr = ctx.errors.validation('Invalid input', {
              capability: cap.name,
              issues: parsed.error.issues,
            });
            const mapped = mapCoreError(validationErr, requestId, apiVersion);
            return reply.status(mapped.status).send(mapped.body);
          }

          const storeKey = buildIdempotencyStoreKey(resolved.operationId, principal, idemKey);
          // A role or scope change can change what a permitted result may show, so the caller's
          // authority is part of the fingerprint: the same key under other authority is another
          // payload (422), never a replay. Same rule as the core /api surface.
          const authority = hashPayload({
            roles: [...ctx.auth.roles].sort(),
            scopes: [...ctx.auth.scopes].sort(),
          });
          let payloadHash: string;
          try {
            payloadHash = hashPayload({ input: parsed.data, authority });
          } catch (hashErr) {
            if (!(hashErr instanceof PayloadTooDeepError)) throw hashErr;
            return reply.status(400).send({
              ok: false,
              error: {
                code: 'validation_failed',
                message: 'Request body nests too deeply',
                requestId,
              },
              meta: { apiVersion },
            });
          }
          // Partner routes run on the control plane (`createDependencies`): the key lives there.
          const storeOpts: IdempotencyStoreOptions = {
            ...(idempotency.ttlMs !== undefined ? { ttlMs: idempotency.ttlMs } : {}),
            database: routeConfig.db,
            plane: 'spine',
          };

          const outcome = await executeIdempotently({
            store: idempotencyStore,
            key: storeKey,
            payloadHash,
            principal,
            options: storeOpts,
            retryOnInFlightAbort: false,
            execute: (executeOptions) =>
              executeCapability(parsedCap, ctx, rawInput, executeOptions),
          });

          if (outcome.kind === 'replay') {
            // A stored result is still a disclosure. Run the capability's current authorization
            // (access policy and its input-aware `authorize`) for this request without running
            // the handler again — also after waiting on an in-flight duplicate. A caller who would
            // be refused now gets the refusal, not the stored result.
            const authorized = await authorizeCapability(cap, ctx, parsed.data);
            if (!authorized.success) {
              const mapped = mapCoreError(authorized.error, requestId, apiVersion);
              return reply.status(mapped.status).send(mapped.body);
            }
            return reply
              .status(200)
              .send(buildSuccessEnvelope(outcome.result, requestId, apiVersion));
          }

          if (outcome.kind === 'conflict') {
            // Another payload under the same key is unprocessable (422); another principal's
            // key conflicts (409).
            const payload = outcome.reason === 'payload';
            return reply.status(payload ? 422 : 409).send({
              ok: false,
              error: {
                code: 'idempotency_conflict',
                message: payload
                  ? 'Idempotency key reused with different payload'
                  : 'Idempotency key belongs to a different principal',
                requestId,
              },
              meta: { apiVersion },
            });
          }

          if (outcome.kind === 'in-progress') {
            return reply
              .status(409)
              .header('retry-after', String(outcome.retryAfterSeconds))
              .send({
                ok: false,
                error: {
                  code: 'idempotency_in_progress',
                  message: 'A request with this idempotency key is in progress',
                  requestId,
                },
                meta: { apiVersion },
              });
          }

          if (outcome.kind === 'aborted') {
            const mapped = mapCoreError(outcome.error, requestId, apiVersion);
            return reply.status(mapped.status).send(mapped.body);
          }

          const result = outcome.result;
          if (!result.success) {
            const mapped = mapCoreError(result.error, requestId, apiVersion);
            return reply.status(mapped.status).send(mapped.body);
          }

          await ctx.audit.record(`api.${resolved.operationId}`, { requestId, live: true });
          return reply.status(200).send(buildSuccessEnvelope(result.data, requestId, apiVersion));
        }

        const result = await executeCapability(cap, ctx, rawInput);
        if (result.success) {
          await ctx.audit.record(`api.${resolved.operationId}`, { requestId, live: true });
          // A streamed answer (`output: streamedBodyOutput`) is sent as its bytes, no envelope.
          if (
            sendIfStreamed(reply, result.data, (error) => {
              app.log.error(
                { operationId: resolved.operationId, requestId, error: errorMessage(error) },
                'streamed answer failed while sending',
              );
            })
          ) {
            return reply;
          }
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

    if (upload) {
      // The body reaches the capability unparsed, as for the core route.
      app.register(async (scope) => {
        scope.removeAllContentTypeParsers();
        scope.addContentTypeParser('*', (_request, payload, done) => done(null, payload));
        registerMethod(scope, resolved.method, fullPath, handler);
      });
    } else {
      registerMethod(app, resolved.method, fullPath, handler);
    }
  }
}

const WELL_FORMED_REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/;

/**
 * Under `requestIds.expose`, the request id an envelope carries: the id Fastify assigned when it is
 * well formed, else a new UUID.
 *
 * Under `@plumbus/core` `createServer` (0.9.0-beta.9+), Fastify's `request.id` is core's request
 * id — a caller's well-formed `x-request-id`/`x-correlation-id`, or a UUID — so this envelope, the
 * `x-request-id` header, the server log line's `reqId` and the audit `correlationId` agree. Same
 * rule as core's `isWellFormedRequestId`, restated so this package keeps its existing core peer
 * floor; Fastify's own default ids (`req-1`) are too short to pass and get a UUID.
 */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type StreamedSender = (reply: FastifyReply, body: unknown, onError?: (e: unknown) => void) => void;

/**
 * Send `data` as a streamed answer when it is one. A streamed body can only come from a core that
 * has `sendStreamedBody`, so both are looked up on the namespace: with an older core (within this
 * package's peer range) nothing is ever streamed and the import still resolves.
 */
function sendIfStreamed(
  reply: FastifyReply,
  data: unknown,
  onError: (error: unknown) => void,
): boolean {
  const core = plumbusCore as {
    isStreamedBody?: (value: unknown) => boolean;
    sendStreamedBody?: StreamedSender;
  };
  if (typeof core.isStreamedBody !== 'function' || typeof core.sendStreamedBody !== 'function') {
    return false;
  }
  if (!core.isStreamedBody(data)) return false;
  core.sendStreamedBody(reply, data, onError);
  return true;
}

type UploadHelpers = {
  streamedUploadFieldOf?: (
    schema: unknown,
  ) => { field: string; options: { maxBytes: number; contentTypes?: string[] } } | undefined;
  streamedUpload?: (
    source: AsyncIterable<Uint8Array>,
    options: {
      contentType?: string;
      contentLength?: number;
      maxBytes?: number;
      contentTypes?: string[];
    },
  ) => { readonly consumed: boolean };
  uploadRequestFields?: (
    header: string | string[] | undefined,
    fromQuery: () => Record<string, unknown>,
  ) => Record<string, unknown>;
  UPLOAD_INPUT_HEADER?: string;
};

/** The upload field of a capability, when the core in use has uploads. */
function uploadFieldName(cap: CapabilityContract): string | undefined {
  return (plumbusCore as UploadHelpers).streamedUploadFieldOf?.(cap.input)?.field;
}

/**
 * How a partner route reads an upload: the field, the other fields (header or query) and the
 * body. Looked up on the core namespace: an upload capability exists only with a core that has
 * these, and an older core in this package's peer range has none.
 */
function uploadRouteOf(cap: CapabilityContract):
  | {
      field: string;
      fields(
        headers: Record<string, string | string[] | undefined>,
        fromQuery: () => Record<string, unknown>,
      ): Record<string, unknown>;
      body(request: FastifyRequest): { readonly consumed: boolean };
    }
  | undefined {
  const core = plumbusCore as UploadHelpers;
  const found = core.streamedUploadFieldOf?.(cap.input);
  if (!found || !core.streamedUpload || !core.uploadRequestFields) return undefined;
  const makeUpload = core.streamedUpload;
  const readFields = core.uploadRequestFields;
  const headerName = core.UPLOAD_INPUT_HEADER ?? 'x-plumbus-input';
  return {
    field: found.field,
    fields: (headers, fromQuery) => readFields(headers[headerName], fromQuery),
    body(request) {
      const length = request.headers['content-length'];
      return makeUpload(request.body as AsyncIterable<Uint8Array>, {
        contentType: request.headers['content-type'],
        ...(typeof length === 'string' && /^\d+$/.test(length)
          ? { contentLength: Number(length) }
          : {}),
        maxBytes: found.options.maxBytes,
        ...(found.options.contentTypes ? { contentTypes: found.options.contentTypes } : {}),
      });
    },
  };
}

function partnerRequestIdOf(request: FastifyRequest): string {
  const assigned = (request as { id?: unknown }).id;
  return typeof assigned === 'string' && WELL_FORMED_REQUEST_ID.test(assigned)
    ? assigned
    : crypto.randomUUID();
}
