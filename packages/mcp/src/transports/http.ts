import { randomUUID } from 'node:crypto';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import type { AuthContext, CapabilityRegistry } from '@plumbus/core';
import { createErrorService, errorToHttpResponse, isPlumbusError } from '@plumbus/core/errors';
import type { McpManifest } from '@plumbus/core/mcp';
import { z } from '@plumbus/core/zod';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { resolveMcpToolCapabilityCached } from '../registry-cache.js';
import { validateMcpServerIdentity } from '../server-identity.js';
import {
  anonymousAuthContext,
  buildManifestFor,
  getCachedFullManifest,
} from '../tool-visibility.js';
import type { McpServerConfig, ResolvedMcpDependencies } from '../types.js';
import {
  insufficientScopeChallenge,
  isOversizedBatch,
  MCP_MAX_BATCH_SIZE,
  type McpOAuthOptions,
  missingScopeRequirement,
  protectedResourceMetadata,
  type ResolvedMcpOAuth,
  resolveMcpOAuth,
  unauthorizedChallenge,
} from './oauth.js';
import {
  createMcpRequestGuard,
  isLoopbackListenAddress,
  McpHostCheck,
  type McpRequestGuardOptions,
} from './request-guard.js';

/** Default {@link RegisterMcpOnFastifyOptions.maxSessionsPerPrincipal} (fair share at capacity). */
export const DEFAULT_MAX_SESSIONS_PER_PRINCIPAL = 32;
/** Default {@link RegisterMcpOnFastifyOptions.sessionEvictionMinIdleMs}: any idle session. */
export const DEFAULT_SESSION_EVICTION_MIN_IDLE_MS = 0;
/** Default {@link RegisterMcpOnFastifyOptions.evictedTaskRetentionMs} (24 hours). */
export const DEFAULT_EVICTED_TASK_RETENTION_MS = 24 * 60 * 60 * 1000;
/** Largest timer delay Node supports; a longer `sessionIdleTimeoutMs` is clamped to it. */
export const MAX_SESSION_IDLE_TIMEOUT_MS = 2 ** 31 - 1;

/** Options `registerMcpOnFastify` reads from the environment when they are not passed. */
export interface McpHttpEnvOptions {
  allowedHosts?: string[];
  allowedOrigins?: string[];
  maxSessionsPerPrincipal?: number;
  hostCheck?: McpHostCheck;
  filterAnonymousDiscovery?: boolean;
}

const envList = (name: string) =>
  z
    .string()
    .transform((raw) =>
      raw
        .split(',')
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0),
    )
    .refine((list) => list.length > 0, `${name} is set but empty`);

const mcpHttpEnvSchema = z.object({
  PLUMBUS_MCP_ALLOWED_HOSTS: envList('PLUMBUS_MCP_ALLOWED_HOSTS').optional(),
  PLUMBUS_MCP_ALLOWED_ORIGINS: envList('PLUMBUS_MCP_ALLOWED_ORIGINS').optional(),
  PLUMBUS_MCP_MAX_SESSIONS_PER_PRINCIPAL: z
    .string()
    .trim()
    .regex(/^\d+$/, 'must be a positive integer')
    .transform(Number)
    .refine((n) => Number.isSafeInteger(n) && n > 0, 'must be a positive integer')
    .optional(),
  PLUMBUS_MCP_HOST_CHECK: z.enum([McpHostCheck.Default, McpHostCheck.Strict]).optional(),
  PLUMBUS_MCP_FILTER_ANONYMOUS_DISCOVERY: z.enum(['true', 'false']).optional(),
});

/**
 * Read `PLUMBUS_MCP_ALLOWED_HOSTS` / `PLUMBUS_MCP_ALLOWED_ORIGINS` (comma-separated),
 * `PLUMBUS_MCP_MAX_SESSIONS_PER_PRINCIPAL`, `PLUMBUS_MCP_HOST_CHECK` (`default` | `strict`)
 * and `PLUMBUS_MCP_FILTER_ANONYMOUS_DISCOVERY` (`true` | `false`).
 * A variable that is set but empty or invalid fails with a structured validation error (an
 * operator who meant to restrict hosts must not silently get the default).
 */
export function readMcpHttpEnv(env: NodeJS.ProcessEnv = process.env): McpHttpEnvOptions {
  const parsed = mcpHttpEnvSchema.safeParse({
    PLUMBUS_MCP_ALLOWED_HOSTS: env.PLUMBUS_MCP_ALLOWED_HOSTS,
    PLUMBUS_MCP_ALLOWED_ORIGINS: env.PLUMBUS_MCP_ALLOWED_ORIGINS,
    PLUMBUS_MCP_MAX_SESSIONS_PER_PRINCIPAL: env.PLUMBUS_MCP_MAX_SESSIONS_PER_PRINCIPAL,
    PLUMBUS_MCP_HOST_CHECK: env.PLUMBUS_MCP_HOST_CHECK,
    PLUMBUS_MCP_FILTER_ANONYMOUS_DISCOVERY: env.PLUMBUS_MCP_FILTER_ANONYMOUS_DISCOVERY,
  });
  if (!parsed.success) {
    throw createErrorService().validation('Invalid MCP HTTP environment variables', {
      issues: parsed.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    });
  }
  const out: McpHttpEnvOptions = {};
  const data = parsed.data;
  if (data.PLUMBUS_MCP_ALLOWED_HOSTS) out.allowedHosts = data.PLUMBUS_MCP_ALLOWED_HOSTS;
  if (data.PLUMBUS_MCP_ALLOWED_ORIGINS) out.allowedOrigins = data.PLUMBUS_MCP_ALLOWED_ORIGINS;
  if (data.PLUMBUS_MCP_MAX_SESSIONS_PER_PRINCIPAL !== undefined) {
    out.maxSessionsPerPrincipal = data.PLUMBUS_MCP_MAX_SESSIONS_PER_PRINCIPAL;
  }
  if (data.PLUMBUS_MCP_HOST_CHECK) out.hostCheck = data.PLUMBUS_MCP_HOST_CHECK;
  if (data.PLUMBUS_MCP_FILTER_ANONYMOUS_DISCOVERY) {
    out.filterAnonymousDiscovery = data.PLUMBUS_MCP_FILTER_ANONYMOUS_DISCOVERY === 'true';
  }
  return out;
}

export interface RegisterMcpOnFastifyOptions {
  /** MCP Streamable HTTP path (default `/mcp`) */
  path?: string;
  /** Discovery document path (default `/mcp/discovery`) */
  discoveryPath?: string;
  /**
   * Use stateless Streamable HTTP (default true). Stateless mode serves every
   * request with a fresh server + transport. Stateful mode (`false`) creates one
   * server + transport per session on `initialize` and binds the session to the
   * authenticated user + tenant.
   */
  stateless?: boolean;
  /**
   * Require a valid Bearer token on the discovery route.
   * Default `false` — discovery is unauthenticated so agents can self-onboard.
   * Set `true` when the tool surface itself is sensitive.
   */
  requireDiscoveryAuth?: boolean;
  /**
   * Without `oauth`, list to a discovery caller without a valid token only the tools an
   * anonymous caller may invoke (the same access policy and `isToolAvailable` check that
   * filter authenticated discovery and `tools/list`), instead of the full registry.
   * Default `false` (the documented legacy full list). With `oauth` anonymous discovery is
   * always filtered. Env: `PLUMBUS_MCP_FILTER_ANONYMOUS_DISCOVERY` (`true` | `false`).
   */
  filterAnonymousDiscovery?: boolean;
  /**
   * Upper bound, in bytes, on a request body sent to the MCP path. When set it is
   * applied as the Fastify route `bodyLimit` (413 above it) and as the SDK
   * transport's `maxRequestBodySize`. When omitted the Fastify instance's
   * `bodyLimit` applies (Fastify default 1 MiB).
   */
  maxRequestBodySize?: number;
  /**
   * Stateful mode only: close a session after this many ms with no request or
   * stream in flight; the client then gets `404 Session not found` and re-initializes.
   * Default 30 minutes (`1_800_000`, since 0.8) so abandoned sessions are released.
   * `0`, `false`, or `Infinity` disables it — sessions then live until the client sends
   * DELETE, the session is evicted at capacity, or the app closes. Finite values above
   * {@link MAX_SESSION_IDLE_TIMEOUT_MS} (2^31−1 ms, about 24.8 days, the longest Node timer)
   * are clamped to it with a one-time warning.
   */
  sessionIdleTimeoutMs?: number | false;
  /**
   * Stateful mode only: maximum number of concurrent sessions kept in memory (default
   * `1_000`). At capacity a new `initialize` evicts an idle session (no request or stream
   * in flight), chosen fairly: see `maxSessionsPerPrincipal`. When no session can be
   * evicted, `503` (JSON-RPC `-32000`).
   */
  maxSessions?: number;
  /**
   * Stateful mode only: fair share of sessions per principal (user + tenant; every
   * anonymous session counts as its own principal), applied **only when the server is at
   * `maxSessions`**. Below capacity every `initialize` is admitted. At capacity: a caller
   * holding this many sessions or more may only evict one of its own idle sessions (else
   * `503`). Any other caller evicts the least-recently-used idle session of the principal
   * holding the most sessions when that principal holds strictly more than the caller will
   * after admission; otherwise the least-recently-used idle session of anyone (as before);
   * `503` only when no session is evictable. Default {@link DEFAULT_MAX_SESSIONS_PER_PRINCIPAL}
   * (`32`). Env: `PLUMBUS_MCP_MAX_SESSIONS_PER_PRINCIPAL`.
   */
  maxSessionsPerPrincipal?: number;
  /**
   * Stateful mode only: a session must have had no request in flight for at least this
   * many ms before `initialize` may evict it. Default `0` (any idle session, as before).
   */
  sessionEvictionMinIdleMs?: number;
  /**
   * Stateful mode only: when `initialize` force-evicts a session of the **same** user +
   * tenant at capacity, that session's tasks stay hidden from every other session (including
   * the one that evicted it) for this many ms, then fall back to the user + tenant check.
   * Default {@link DEFAULT_EVICTED_TASK_RETENTION_MS} (24 h). `0` releases them at once (the
   * 0.7.3 behaviour). Evictions caused by another principal always release them at once.
   */
  evictedTaskRetentionMs?: number;
  /**
   * `Host` header values the MCP path, discovery route and OAuth metadata routes answer
   * (at least one entry when set). When set it is enforced for every request. Entries are
   * `host` (any port), `host:port`, or `*.example.com` (any subdomain, not the apex).
   * When unset, only a browser request that is same-origin with an unrecognized `Host` on a
   * loopback socket is refused (DNS rebinding). Env: `PLUMBUS_MCP_ALLOWED_HOSTS`
   * (comma-separated). See docs/mcp/transports.md.
   */
  allowedHosts?: string[];
  /**
   * Browser `Origin` values allowed besides the request's own origin. When set, requests
   * carrying any other `Origin` get `403`; `Origin: null` (an opaque origin) is treated like
   * any other cross-origin value and can be allowed with the entry `'null'`. When unset,
   * cross-origin browser requests (including `null`) are not refused by this guard. Requests
   * without `Origin` are never affected. Env: `PLUMBUS_MCP_ALLOWED_ORIGINS` (comma-separated).
   */
  allowedOrigins?: string[];
  /**
   * `'strict'` refuses every request (browser or not) whose `Host` is not a loopback name
   * (on a loopback socket), the server's own IP or the `oauth.resource` host, when
   * `allowedHosts` is unset. Default `'default'`. Env: `PLUMBUS_MCP_HOST_CHECK`.
   */
  hostCheck?: McpHostCheck;
  /**
   * Make the transport an OAuth 2.0 protected resource (MCP authorization spec
   * 2025-11-25, RFC 9728). Serves the protected-resource metadata, answers missing
   * or invalid tokens with a `WWW-Authenticate` challenge pointing at it, and refuses
   * requests whose token lacks a required scope with `403 insufficient_scope`.
   * Registration fails unless `config.authAdapter.verifiesAudience` is exactly
   * `oauth.resource` (a string or a one-element array). Omit to keep the plain Bearer behavior. See docs/mcp/oauth.md.
   */
  oauth?: McpOAuthOptions;
}

/** Default idle timeout for stateful MCP sessions: 30 minutes. */
const DEFAULT_SESSION_IDLE_TIMEOUT_MS = 30 * 60 * 1000;

/**
 * Resolve `sessionIdleTimeoutMs` to the timer delay, or `undefined` for no idle expiry.
 * Unset → 30 minutes; `0` / `false` / `Infinity` → disabled; finite values above
 * {@link MAX_SESSION_IDLE_TIMEOUT_MS} are clamped with a one-time warning; negative or NaN → RangeError.
 * @internal exported for tests
 */
export function resolveSessionIdleTimeoutMs(value: number | false | undefined): number | undefined {
  if (value === false) return undefined;
  const requested = value ?? DEFAULT_SESSION_IDLE_TIMEOUT_MS;
  if (Number.isNaN(requested) || requested < 0) {
    throw new RangeError(
      `sessionIdleTimeoutMs must be a positive number of ms, or 0 / false / Infinity to disable it, got ${String(requested)}`,
    );
  }
  if (requested === 0 || requested === Number.POSITIVE_INFINITY) return undefined;
  if (requested > MAX_SESSION_IDLE_TIMEOUT_MS) {
    // Node would fire a longer timer after 1 ms (TimeoutOverflowWarning); clamp instead.
    warnIdleTimeoutClamped(requested);
    return MAX_SESSION_IDLE_TIMEOUT_MS;
  }
  return requested;
}

interface McpHttpSession {
  transport: StreamableHTTPServerTransport;
  server: Server;
  /** Ownership key: only this user + tenant may use the session. */
  principal: string;
  /** Fairness key at capacity: the principal, or a unique key per anonymous session. */
  fairKey: string;
  auth: AuthContext;
  /** Set when the session was evicted at capacity (its tasks were already handled). */
  evicted: boolean;
  inFlight: number;
  /** `Date.now()` when the session last had a request start or end. */
  lastActiveAt: number;
  idleTimer?: ReturnType<typeof setTimeout>;
}

/** Sessions are bound to the authenticated user + tenant that initialized them. */
function principalKey(auth: AuthContext): string {
  return JSON.stringify([auth.userId ?? null, auth.tenantId ?? null]);
}

/** Anonymous sessions are not pooled for fairness: each is its own principal. */
function fairnessKey(auth: AuthContext): string {
  return auth.userId ? principalKey(auth) : `anonymous:${randomUUID()}`;
}

function sendJsonRpcError(
  reply: FastifyReply,
  status: number,
  code: number,
  message: string,
): FastifyReply {
  return reply.code(status).send({ jsonrpc: '2.0', error: { code, message }, id: null });
}

/** Production servers without OAuth still serve the full tool list to anonymous discovery. */
function warnAnonymousDiscovery(): void {
  console.warn(
    '[plumbus:mcp] Discovery served the full tool list to a caller without a valid token. ' +
      'Configure `oauth` (anonymous callers then see only public tools), set ' +
      '`filterAnonymousDiscovery: true` (only the tools an anonymous caller may invoke) or ' +
      '`requireDiscoveryAuth: true`. The next minor line will stop listing tools to anonymous callers.',
  );
}

/** At startup: discovery lists the full registry to anyone who can reach a non-loopback socket. */
function warnUnauthenticatedDiscoveryListen(address: string): void {
  console.warn(
    `[plumbus:mcp] Listening on non-loopback address ${address} and serving the full tool list ` +
      '(names, descriptions, schemas) to discovery callers without a valid token. Set ' +
      '`filterAnonymousDiscovery: true` (env PLUMBUS_MCP_FILTER_ANONYMOUS_DISCOVERY=true) to list ' +
      'only the tools an anonymous caller may invoke, or `requireDiscoveryAuth: true` / `oauth`.',
  );
}

let warnedIdleTimeoutClamp = false;

/** One warning per process when `sessionIdleTimeoutMs` exceeds the longest Node timer. */
function warnIdleTimeoutClamped(requested: number): void {
  if (warnedIdleTimeoutClamp) return;
  warnedIdleTimeoutClamp = true;
  console.warn(
    `[plumbus:mcp] sessionIdleTimeoutMs ${requested} exceeds the longest timer Node supports; ` +
      `using ${MAX_SESSION_IDLE_TIMEOUT_MS} ms (about 24.8 days).`,
  );
}

/** @internal Test hook: reset the one-time idle-timeout clamp warning. */
export function resetMcpIdleTimeoutClampWarningForTests(): void {
  warnedIdleTimeoutClamp = false;
}

/** Minimal session fields needed by {@link selectEvictionVictim}. */
export interface McpEvictionCandidate {
  fairKey: string;
  inFlight: number;
  lastActiveAt: number;
}

/**
 * @internal Select a victim session id at capacity in a single O(S) pass over `sessions`
 * plus an O(P) scan over principals (no sorting, no rescanning `sessions`).
 *
 * Preserves the exact Map insertion / LRU order and fairness priority:
 * 1. If the requester holds at least `maxSessionsPerPrincipal` sessions (including pending),
 *    pick the requester's earliest evictable session (or `undefined`).
 * 2. Otherwise pick the earliest evictable session of the heaviest other principal holding
 *    strictly more than `mine + 1` sessions (breaking count ties by earliest appearance in
 *    `counts`, matching a stable descending sort on `counts`).
 * 3. Otherwise fall back to the earliest evictable session of any principal.
 */
export function selectEvictionVictim(
  sessions: ReadonlyMap<string, McpEvictionCandidate>,
  pending: ReadonlyMap<string, number>,
  requesterFairKey: string,
  maxSessionsPerPrincipal: number,
  evictionMinIdleMs: number,
  now: number,
): string | undefined {
  const counts = new Map<string, number>();
  const firstEvictableByPrincipal = new Map<string, string>();
  let firstEvictableAny: string | undefined;

  for (const [id, session] of sessions) {
    const k = session.fairKey;
    counts.set(k, (counts.get(k) ?? 0) + 1);
    if (session.inFlight === 0 && now - session.lastActiveAt >= evictionMinIdleMs) {
      if (firstEvictableAny === undefined) firstEvictableAny = id;
      if (!firstEvictableByPrincipal.has(k)) firstEvictableByPrincipal.set(k, id);
    }
  }
  for (const [k, n] of pending) {
    counts.set(k, (counts.get(k) ?? 0) + n);
  }

  const mine = counts.get(requesterFairKey) ?? 0;
  if (mine >= maxSessionsPerPrincipal) {
    return firstEvictableByPrincipal.get(requesterFairKey);
  }

  let bestId: string | undefined;
  let bestCount = mine + 1;
  for (const [k, count] of counts) {
    if (k === requesterFairKey || count <= bestCount) continue;
    const candidateId = firstEvictableByPrincipal.get(k);
    if (candidateId !== undefined) {
      bestCount = count;
      bestId = candidateId;
    }
  }
  return bestId ?? firstEvictableAny;
}

function isInitializeBody(body: unknown): boolean {
  return Array.isArray(body) ? body.some((m) => isInitializeRequest(m)) : isInitializeRequest(body);
}

/**
 * Mount MCP Streamable HTTP transport and discovery route on a Fastify app.
 *
 * Requests are served by a fresh server + transport per request (stateless) or
 * per session (stateful). The returned `server` / `transport` pair is not
 * connected to any client; it is kept for API compatibility and closed with the
 * Fastify app.
 */
export async function registerMcpOnFastify(
  app: FastifyInstance,
  inputConfig: McpServerConfig,
  mcpOptions: RegisterMcpOnFastifyOptions = {},
): Promise<{ server: Server; transport: StreamableHTTPServerTransport }> {
  const {
    createMcpServer,
    createMcpServerForCaller,
    releaseMcpSessionTasks,
    withResolvedIdempotencyStore,
  } = await import('../server.js');
  // The caller's config object is kept (its fields are read live, as before); stateless mode
  // derives a config per request through withResolvedIdempotencyStore, which pins the one
  // default store resolved for this object, so retried keys replay.
  const config = inputConfig;
  const path = mcpOptions.path ?? '/mcp';
  const discoveryPath = mcpOptions.discoveryPath ?? '/mcp/discovery';
  const stateless = mcpOptions.stateless ?? true;
  const requireDiscoveryAuth = mcpOptions.requireDiscoveryAuth ?? false;
  const maxRequestBodySize = mcpOptions.maxRequestBodySize;
  if (
    maxRequestBodySize !== undefined &&
    !(Number.isFinite(maxRequestBodySize) && maxRequestBodySize > 0)
  ) {
    throw new RangeError(
      `maxRequestBodySize must be a positive number of bytes, got ${String(maxRequestBodySize)}`,
    );
  }

  // Validated before anything is started: a bad `oauth` block or an adapter that
  // does not verify the audience fails registration.
  const oauth: ResolvedMcpOAuth | undefined =
    mcpOptions.oauth !== undefined
      ? resolveMcpOAuth(mcpOptions.oauth, config.authAdapter, path)
      : undefined;

  // Validates the config eagerly (e.g. maxToolInputElements, unique tool names, idempotent tools)
  // and keeps the historical `{ server, transport }` return shape.
  const validatedIdentity = validateMcpServerIdentity(config.server);
  const compatServer = createMcpServer(config, { validatedIdentity });
  const perCallerServerOptions = { skipStartupChecks: true, validatedIdentity } as const;
  const compatTransport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    maxRequestBodySize,
  });
  await compatServer.connect(compatTransport);

  // `undefined` means no idle expiry (`0` / `false` / `Infinity`); default is 30 minutes.
  const sessionIdleTimeoutMs = resolveSessionIdleTimeoutMs(mcpOptions.sessionIdleTimeoutMs);

  const evictedTaskRetentionMs = mcpOptions.evictedTaskRetentionMs;
  if (
    evictedTaskRetentionMs !== undefined &&
    !(Number.isFinite(evictedTaskRetentionMs) && evictedTaskRetentionMs >= 0)
  ) {
    throw new RangeError(
      `evictedTaskRetentionMs must be a non-negative number of ms, got ${String(evictedTaskRetentionMs)}`,
    );
  }

  const evictionMinIdleMs =
    mcpOptions.sessionEvictionMinIdleMs ?? DEFAULT_SESSION_EVICTION_MIN_IDLE_MS;
  if (!(Number.isFinite(evictionMinIdleMs) && evictionMinIdleMs >= 0)) {
    throw new RangeError(
      `sessionEvictionMinIdleMs must be a non-negative number of ms, got ${String(evictionMinIdleMs)}`,
    );
  }

  // Options not passed fall back to PLUMBUS_MCP_* variables (also how an older `plumbus`
  // CLI that does not forward the options can configure them).
  const env = readMcpHttpEnv();
  const filterAnonymousDiscovery =
    mcpOptions.filterAnonymousDiscovery ?? env.filterAnonymousDiscovery ?? false;

  // One warning when the app starts listening, if anonymous discovery would list the full
  // registry on an address other than loopback. The default host is unchanged.
  if (!requireDiscoveryAuth && !oauth && !filterAnonymousDiscovery) {
    app.addHook('onListen', async () => {
      const address = app.server.address();
      if (address && typeof address === 'object' && !isLoopbackListenAddress(address.address)) {
        warnUnauthenticatedDiscoveryListen(address.address);
      }
    });
  }

  const maxSessions = mcpOptions.maxSessions ?? 1_000;
  if (!(Number.isInteger(maxSessions) && maxSessions > 0)) {
    throw new RangeError(`maxSessions must be a positive integer, got ${String(maxSessions)}`);
  }
  const maxSessionsPerPrincipal =
    mcpOptions.maxSessionsPerPrincipal ??
    env.maxSessionsPerPrincipal ??
    DEFAULT_MAX_SESSIONS_PER_PRINCIPAL;
  if (!(Number.isInteger(maxSessionsPerPrincipal) && maxSessionsPerPrincipal > 0)) {
    throw new RangeError(
      `maxSessionsPerPrincipal must be a positive integer, got ${String(maxSessionsPerPrincipal)}`,
    );
  }

  // One Host/Origin guard shared by the MCP path, discovery and the OAuth metadata routes.
  const guard = createMcpRequestGuard({
    allowedHosts: mcpOptions.allowedHosts ?? env.allowedHosts,
    allowedOrigins: mcpOptions.allowedOrigins ?? env.allowedOrigins,
    hostCheck: mcpOptions.hostCheck ?? env.hostCheck,
    ...(oauth && { resourceUrls: [oauth.options.resource] }),
  });

  /** Sessions in LRU order (least recently used first). */
  const sessions = new Map<string, McpHttpSession>();
  /** Sessions being initialized (by fairness key), counted so concurrent initializes cannot overshoot. */
  const pending = new Map<string, number>();
  let pendingTotal = 0;

  const armIdleTimer = (session: McpHttpSession): void => {
    if (sessionIdleTimeoutMs === undefined || session.inFlight > 0) return;
    if (session.idleTimer) clearTimeout(session.idleTimer);
    session.idleTimer = setTimeout(() => {
      void session.transport.close().catch(() => {});
    }, sessionIdleTimeoutMs);
    session.idleTimer.unref?.();
  };

  /** Track a request against its session so idle expiry and capacity eviction never cut an open stream. */
  const trackRequest = (session: McpHttpSession, reply: FastifyReply): void => {
    session.lastActiveAt = Date.now();
    // If the client already dropped the socket before tracking began, 'close' will not fire again.
    if (reply.raw.closed || reply.raw.destroyed) {
      armIdleTimer(session);
      return;
    }
    session.inFlight++;
    if (session.idleTimer) clearTimeout(session.idleTimer);
    session.idleTimer = undefined;
    reply.raw.once('close', () => {
      session.inFlight = Math.max(0, session.inFlight - 1);
      session.lastActiveAt = Date.now();
      armIdleTimer(session);
    });
  };

  /** Who is asking for a slot at capacity. */
  interface Requester {
    principal: string;
    fairKey: string;
  }

  /**
   * Force-evict a chosen session. When the requester is the same user + tenant as the evicted
   * session, its tasks stay hidden for `evictedTaskRetentionMs` (a sibling must not gain them by
   * forcing the eviction). Any other requester never had access to them: they are released to
   * the user + tenant check at once, as 0.7.3 did for every eviction.
   */
  const evictSession = (requester: Requester, id: string, candidate: McpHttpSession): void => {
    if (candidate.idleTimer) {
      clearTimeout(candidate.idleTimer);
      candidate.idleTimer = undefined;
    }
    candidate.evicted = true;
    sessions.delete(id);
    if (candidate.principal === requester.principal) {
      releaseMcpSessionTasks(id, {
        forced: true,
        ...(evictedTaskRetentionMs !== undefined && { retentionMs: evictedTaskRetentionMs }),
        config,
        auth: candidate.auth,
      });
    } else {
      releaseMcpSessionTasks(id, { config, auth: candidate.auth });
    }
    void candidate.transport.close().catch(() => {});
    void candidate.server.close().catch(() => {});
  };

  /**
   * At global capacity, free one slot for `requester` in a single O(S) pass over `sessions`
   * plus O(P) victim selection. A caller at or above its fair share (`maxSessionsPerPrincipal`)
   * may only evict its own idle session. Any other caller evicts from the heaviest principal
   * holding strictly more sessions than the caller will (LRU idle session); failing that, the
   * least-recently-used idle session of anyone (0.7.3).
   */
  const evictForCapacity = (requester: Requester): boolean => {
    const victimId = selectEvictionVictim(
      sessions,
      pending,
      requester.fairKey,
      maxSessionsPerPrincipal,
      evictionMinIdleMs,
      Date.now(),
    );
    if (victimId === undefined) return false;
    const victim = sessions.get(victimId);
    if (victim === undefined) return false;
    evictSession(requester, victimId, victim);
    return true;
  };

  /** Below `maxSessions` every session is admitted; at capacity one slot is freed, else 503. */
  const admitSession = (requester: Requester): { status: 503; message: string } | undefined => {
    while (sessions.size + pendingTotal >= maxSessions) {
      if (!evictForCapacity(requester)) {
        return { status: 503, message: 'Too many active MCP sessions' };
      }
    }
    return undefined;
  };

  // preClose: open SSE streams would otherwise keep `app.close()` waiting.
  app.addHook('preClose', async () => {
    const entries = [...sessions.entries()];
    sessions.clear();
    for (const [id, s] of entries) {
      if (s.idleTimer) {
        clearTimeout(s.idleTimer);
        s.idleTimer = undefined;
      }
      // Shutdown is a clean end: tasks fall back to the user + tenant check.
      releaseMcpSessionTasks(id, { config, auth: s.auth });
    }
    await Promise.allSettled(entries.map(([, s]) => s.transport.close()));
    await compatServer.close().catch(() => {});
  });

  // Every reply of the MCP endpoint and of discovery is `Cache-Control: no-store`, refusals
  // (401/403/404/405/413/503, Host/Origin guard) included: they answer one caller's token and must never be kept by a
  // browser or an intermediary. Set before body parsing so Fastify's own errors carry it too; the
  // SDK's streamed replies are rewritten in `flushReplyHeadersToRaw`.
  const noStore = async (_request: unknown, reply: FastifyReply): Promise<void> => {
    reply.header('cache-control', MCP_CACHE_CONTROL);
  };
  const routeOptions = {
    onRequest: noStore,
    ...(maxRequestBodySize !== undefined ? { bodyLimit: maxRequestBodySize } : {}),
  };

  app.all(path, routeOptions, async (request, reply) => {
    // DNS-rebinding / cross-origin protection runs before anything else, for every method.
    const rejected = guard(request);
    if (rejected) return sendJsonRpcError(reply, rejected.status, -32000, rejected.message);

    const header =
      typeof request.headers.authorization === 'string' ? request.headers.authorization : undefined;
    // Transport authentication runs before handing ownership of the socket to the SDK.
    let auth: AuthContext | null = null;
    try {
      auth = header ? await config.authAdapter.authenticate(header) : null;
    } catch {
      /* fail closed */
    }
    if (!auth) {
      if (oauth)
        reply.header('www-authenticate', unauthorizedChallenge(oauth, header !== undefined));
      return reply.code(401).send({ error: 'unauthorized' });
    }

    // Stateless Streamable HTTP serves POST JSON-RPC only: reject standalone GET SSE streams
    // and session DELETE with 405 before dependency resolution so no client can pin an idle
    // stream or data-plane lease. MCP SDK clients handle 405 on GET by skipping standalone SSE.
    if (stateless && request.method !== 'POST') {
      return reply.code(405).header('allow', 'POST').send({ error: 'method_not_allowed' });
    }

    // Same batch bound as the SDK, enforced before any per-message work (scope checks,
    // availability hooks), so an oversized batch is refused at no cost.
    if (isOversizedBatch(request.body)) {
      return sendJsonRpcError(
        reply,
        400,
        -32600,
        `Invalid Request: Batch must not exceed ${MCP_MAX_BATCH_SIZE} messages`,
      );
    }

    // Resolve async per-request dependencies (tenant binding, live session/role projection)
    // before scope checks, instructions, or SDK socket handoff.
    let initialResolved: ResolvedMcpDependencies | undefined;
    let initialBypassTenantScope = false;
    let releaseInitialOnce: (() => void) | undefined;
    if (config.resolveDependencies) {
      initialBypassTenantScope = bodyBypassesTenantScope(config.registry, request.body);
      try {
        initialResolved = await config.resolveDependencies(auth, {
          bypassTenantScope: initialBypassTenantScope,
        });
      } catch (err) {
        const failure = dependencyErrorToHttp(err);
        return reply.code(failure.statusCode).send(failure.body);
      }
      let released = false;
      releaseInitialOnce = () => {
        if (released) return;
        released = true;
        initialResolved?.release?.();
      };
      // A client that left meanwhile emits no further 'close' to release the lease on.
      if (reply.raw.closed || reply.raw.destroyed) {
        releaseInitialOnce();
        return;
      }
      releaseWhenDone(reply, releaseInitialOnce);
      auth = initialResolved.dependencies.auth ?? auth;
    }

    // Scopes are checked on the parsed JSON-RPC body before the SDK owns the socket.
    if (oauth) {
      const scopes = await missingScopeRequirement(oauth, config, request.body, auth);
      if (scopes !== undefined) {
        return reply
          .code(403)
          .header('www-authenticate', insufficientScopeChallenge(oauth, scopes))
          .send({ error: 'insufficient_scope' });
      }
    }

    if (stateless) {
      // The SDK refuses to reuse a stateless transport: one server + transport per request.
      // Reuse the already-authenticated principal (and the initial dependency resolution once,
      // when `bypassTenantScope` matches) so a single request never verifies or queries twice.
      let reusableResolved = initialResolved;
      const baseResolveDependencies = config.resolveDependencies;
      const statelessConfig: McpServerConfig = {
        ...withResolvedIdempotencyStore(config),
        authAdapter: {
          ...config.authAdapter,
          authenticate: async (h) => (h === header ? auth : config.authAdapter.authenticate(h)),
        },
        ...(baseResolveDependencies
          ? {
              resolveDependencies: async (callAuth, callOptions) => {
                const wantBypass = callOptions?.bypassTenantScope === true;
                if (
                  reusableResolved &&
                  wantBypass === initialBypassTenantScope &&
                  callAuth === auth
                ) {
                  const reused = reusableResolved;
                  reusableResolved = undefined;
                  // Lease lifetime is owned by `releaseWhenDone(reply, ...)` above.
                  return { dependencies: reused.dependencies, db: reused.db };
                }
                return baseResolveDependencies(callAuth, callOptions);
              },
            }
          : {}),
      };
      const server = await createMcpServerForCaller(statelessConfig, auth, perCallerServerOptions);
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        maxRequestBodySize,
      });
      reply.raw.on('close', () => {
        void transport.close().catch(() => {});
        void server.close().catch(() => {});
      });
      await server.connect(transport);
      // Tell Fastify we're taking over the response; flush headers set on `reply` by earlier
      // hooks onto `reply.raw` before hijacking so the MCP transport preserves them.
      flushReplyHeadersToRaw(reply);
      reply.hijack();
      await transport.handleRequest(request.raw, reply.raw, request.body);
      return;
    }

    const sessionHeader = request.headers['mcp-session-id'];
    const sessionId = typeof sessionHeader === 'string' ? sessionHeader : undefined;
    if (sessionId !== undefined) {
      const session = sessions.get(sessionId);
      // A session held by another principal reads exactly like an unknown session.
      if (!session || session.principal !== principalKey(auth)) {
        return sendJsonRpcError(reply, 404, -32001, 'Session not found');
      }
      // Refresh LRU position so active sessions are evicted after idle ones.
      sessions.delete(sessionId);
      sessions.set(sessionId, session);
      trackRequest(session, reply);
      // Stateful sessions resolve & release fresh dependencies inside each server handler.
      releaseInitialOnce?.();
      flushReplyHeadersToRaw(reply);
      reply.hijack();
      await session.transport.handleRequest(request.raw, reply.raw, request.body);
      return;
    }

    if (request.method !== 'POST' || !isInitializeBody(request.body)) {
      return sendJsonRpcError(reply, 400, -32000, 'Bad Request: No valid session ID provided');
    }

    // If the client already disconnected during auth or scope checks, bail out before
    // evicting any live idle session or reserving capacity.
    if (reply.raw.closed || reply.raw.destroyed) {
      return;
    }

    const principal = principalKey(auth);
    const fairKey = fairnessKey(auth);
    const refused = admitSession({ principal, fairKey });
    if (refused) return sendJsonRpcError(reply, refused.status, -32000, refused.message);

    // Reserve the slot until the session is initialized or this request ends.
    let reserved = true;
    pending.set(fairKey, (pending.get(fairKey) ?? 0) + 1);
    pendingTotal++;
    const releaseReservation = (): void => {
      if (!reserved) return;
      reserved = false;
      pendingTotal--;
      const left = (pending.get(fairKey) ?? 1) - 1;
      if (left > 0) pending.set(fairKey, left);
      else pending.delete(fairKey);
    };
    reply.raw.once('close', releaseReservation);

    // One server per session, created after auth: instructions are resolved for its principal.
    let server: Server;
    try {
      server = await createMcpServerForCaller(config, auth, perCallerServerOptions);
    } catch (err) {
      releaseReservation();
      throw err;
    }
    if (reply.raw.closed || reply.raw.destroyed) {
      releaseReservation();
      void server.close().catch(() => {});
      return;
    }
    const sessionAuth = auth;
    let record: McpHttpSession | undefined;
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      maxRequestBodySize,
      onsessioninitialized: (id) => {
        releaseReservation();
        record = {
          transport,
          server,
          principal,
          fairKey,
          auth: sessionAuth,
          evicted: false,
          inFlight: 0,
          lastActiveAt: Date.now(),
        };
        sessions.set(id, record);
        trackRequest(record, reply);
      },
    });
    transport.onclose = () => {
      void server.close().catch(() => {});
      const id = transport.sessionId;
      if (!id) return;
      const session = sessions.get(id);
      if (session?.transport === transport) {
        if (session.idleTimer) clearTimeout(session.idleTimer);
        sessions.delete(id);
      }
      // DELETE, idle timeout or shutdown: a clean end releases the session's tasks to the
      // user + tenant check. A capacity eviction already handled them.
      if (record && !record.evicted) {
        releaseMcpSessionTasks(id, { config, auth: sessionAuth });
      }
    };
    try {
      await server.connect(transport);
      releaseInitialOnce?.();
      flushReplyHeadersToRaw(reply);
      reply.hijack();
      await transport.handleRequest(request.raw, reply.raw, request.body);
    } finally {
      releaseReservation();
    }
  });

  if (oauth) {
    const metadata = protectedResourceMetadata(oauth);
    for (const metadataPath of oauth.metadataPaths) {
      app.get(metadataPath, async (request, reply) => {
        const rejected = guard(request);
        if (rejected) return reply.code(rejected.status).send({ error: rejected.message });
        await reply.header('cache-control', 'max-age=3600').send(metadata);
      });
    }
  }

  let warnedAnonymousDiscovery = false;
  const authHints = {
    tokenHeader: 'Authorization',
    tokenScheme: 'Bearer',
    ...(oauth && { resourceMetadataUrl: oauth.resourceMetadataUrl }),
  };

  app.get(discoveryPath, { onRequest: noStore }, async (request, reply) => {
    const rejected = guard(request);
    if (rejected) return reply.code(rejected.status).send({ error: rejected.message });

    const authHeader =
      typeof request.headers.authorization === 'string' ? request.headers.authorization : undefined;
    const refuse = async (): Promise<void> => {
      if (oauth) {
        reply.header('www-authenticate', unauthorizedChallenge(oauth, authHeader !== undefined));
      }
      await reply.code(401).send({ error: 'unauthorized' });
    };

    let auth: AuthContext | null = null;
    if (authHeader !== undefined) {
      try {
        auth = await config.authAdapter.authenticate(authHeader);
      } catch {
        return refuse();
      }
      // A presented but invalid token is refused when discovery is protected.
      if (!auth && (requireDiscoveryAuth || oauth)) return refuse();
    } else if (requireDiscoveryAuth) {
      return refuse();
    }

    let manifest: McpManifest;
    if (auth) {
      if (config.resolveDependencies) {
        let resolved: ResolvedMcpDependencies;
        try {
          resolved = await config.resolveDependencies(auth);
        } catch (err) {
          const failure = dependencyErrorToHttp(err);
          return reply.code(failure.statusCode).send(failure.body);
        }
        try {
          manifest = await buildManifestFor(config, resolved.dependencies.auth ?? auth);
        } finally {
          resolved.release?.();
        }
      } else {
        manifest = await buildManifestFor(config, auth);
      }
    } else if (oauth || filterAnonymousDiscovery) {
      // Only the tools an anonymous caller may invoke (access policy + isToolAvailable).
      manifest = await buildManifestFor(config, anonymousAuthContext());
    } else {
      // Documented legacy behavior: callers without a valid token get the full list.
      if (!warnedAnonymousDiscovery && process.env.NODE_ENV === 'production') {
        warnedAnonymousDiscovery = true;
        warnAnonymousDiscovery();
      }
      manifest = getCachedFullManifest(config.registry, config.structuredOutput !== false);
    }
    await reply.send({ manifest, auth: authHints });
  });

  return { server: compatServer, transport: compatTransport };
}

export interface StartHttpServerOptions {
  config: McpServerConfig;
  port: number;
  host?: string;
  mcpPath?: string;
  /** Forwarded to `registerMcpOnFastify` — see `RegisterMcpOnFastifyOptions.maxRequestBodySize`. */
  maxRequestBodySize?: number;
  /** Forwarded to `registerMcpOnFastify` — see `RegisterMcpOnFastifyOptions.oauth`. */
  oauth?: McpOAuthOptions;
  /** Forwarded to `registerMcpOnFastify` — see `RegisterMcpOnFastifyOptions.allowedHosts`. */
  allowedHosts?: McpRequestGuardOptions['allowedHosts'];
  /** Forwarded to `registerMcpOnFastify` — see `RegisterMcpOnFastifyOptions.allowedOrigins`. */
  allowedOrigins?: McpRequestGuardOptions['allowedOrigins'];
  /** Forwarded to `registerMcpOnFastify` — see `RegisterMcpOnFastifyOptions.maxSessionsPerPrincipal`. */
  maxSessionsPerPrincipal?: number;
  /** Forwarded to `registerMcpOnFastify` — see `RegisterMcpOnFastifyOptions.sessionIdleTimeoutMs`. */
  sessionIdleTimeoutMs?: number | false;
  /** Forwarded to `registerMcpOnFastify` — see `RegisterMcpOnFastifyOptions.sessionEvictionMinIdleMs`. */
  sessionEvictionMinIdleMs?: number;
  /** Forwarded to `registerMcpOnFastify` — see `RegisterMcpOnFastifyOptions.hostCheck`. */
  hostCheck?: McpHostCheck;
  /** Forwarded to `registerMcpOnFastify` — see `RegisterMcpOnFastifyOptions.evictedTaskRetentionMs`. */
  evictedTaskRetentionMs?: number;
  /** Forwarded to `registerMcpOnFastify` — see `RegisterMcpOnFastifyOptions.filterAnonymousDiscovery`. */
  filterAnonymousDiscovery?: boolean;
}

/** The `Cache-Control` of every reply of the MCP endpoint and of discovery. */
export const MCP_CACHE_CONTROL = 'no-store';

/** `no-store`, keeping a `no-transform` directive (the SDK's SSE streams carry one so proxies leave them intact). */
function noStoreKeeping(existing: unknown): string {
  const directives = (Array.isArray(existing) ? existing.join(',') : String(existing ?? ''))
    .split(',')
    .map((part) => part.trim().toLowerCase());
  return directives.includes('no-transform')
    ? `${MCP_CACHE_CONTROL}, no-transform`
    : MCP_CACHE_CONTROL;
}

/**
 * The SDK writes its own `Cache-Control: no-cache, no-transform` in `writeHead`, and headers passed
 * to `writeHead` win over ones set before it: rewrite that one header to `no-store` at write time.
 */
function enforceNoStoreOnRaw(raw: FastifyReply['raw']): void {
  const writeHead = raw.writeHead.bind(raw) as (...args: unknown[]) => typeof raw;
  raw.writeHead = ((...args: unknown[]) => {
    const at = typeof args[1] === 'string' ? 2 : 1;
    const headers = args[at];
    if (Array.isArray(headers)) {
      const kept: unknown[] = [];
      let existing: unknown = raw.getHeader('cache-control');
      for (let i = 0; i + 1 < headers.length; i += 2) {
        if (String(headers[i]).toLowerCase() === 'cache-control') existing = headers[i + 1];
        else kept.push(headers[i], headers[i + 1]);
      }
      args[at] = [...kept, 'cache-control', noStoreKeeping(existing)];
    } else if (headers && typeof headers === 'object') {
      const kept: Record<string, unknown> = {};
      let existing: unknown = raw.getHeader('cache-control');
      for (const [name, value] of Object.entries(headers)) {
        if (name.toLowerCase() === 'cache-control') existing = value;
        else kept[name] = value;
      }
      kept['cache-control'] = noStoreKeeping(existing);
      args[at] = kept;
    } else {
      raw.setHeader('cache-control', noStoreKeeping(raw.getHeader('cache-control')));
    }
    return writeHead(...args);
  }) as typeof raw.writeHead;
}

/**
 * Copy headers accumulated on Fastify's `reply` (from `onRequest` / `preHandler` hooks,
 * e.g. correlation IDs, CORS, or security headers) onto `reply.raw` before `reply.hijack()`,
 * because hijacked replies bypass Fastify's normal `writeHead` path. The SDK's own
 * `Cache-Control` is turned into `no-store` when it writes ({@link MCP_CACHE_CONTROL}).
 */
function flushReplyHeadersToRaw(reply: FastifyReply): void {
  const raw = reply.raw;
  if (raw.headersSent) return;
  for (const [name, value] of Object.entries(reply.getHeaders())) {
    if (value === undefined) continue;
    if (raw.hasHeader(name)) continue;
    raw.setHeader(name, value);
  }
  enforceNoStoreOnRaw(raw);
}

/** Run `release` once, when `reply`'s response ends however it ends (mirrors route-generator.ts). */
function releaseWhenDone(reply: FastifyReply, release: (() => void) | undefined): void {
  if (!release) return;
  let done = false;
  const once = (): void => {
    if (done) return;
    done = true;
    release();
  };
  const raw = reply.raw;
  if (typeof raw?.once !== 'function') {
    once();
    return;
  }
  raw.once('finish', once);
  raw.once('close', once);
}

function dependencyErrorToHttp(err: unknown): {
  statusCode: number;
  body: { error: { code: string; message: string; metadata?: Record<string, unknown> } };
} {
  if (isPlumbusError(err)) {
    return errorToHttpResponse(err);
  }
  return {
    statusCode: 500,
    body: { error: { code: 'internal', message: 'An internal error occurred' } },
  };
}

function bodyBypassesTenantScope(registry: CapabilityRegistry, body: unknown): boolean {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return false;
  const msg = body as { method?: unknown; params?: unknown };
  if (msg.method !== 'tools/call') return false;
  if (msg.params === null || typeof msg.params !== 'object' || Array.isArray(msg.params)) {
    return false;
  }
  const name = (msg.params as { name?: unknown }).name;
  if (typeof name !== 'string' || name.length === 0) return false;
  const cap = resolveMcpToolCapabilityCached(registry, name);
  return cap?.access?.tenantScoped === false;
}

/** Standalone Fastify server exposing MCP over Streamable HTTP. */
export async function startHttpServer(options: StartHttpServerOptions): Promise<{
  app: FastifyInstance;
  close: () => Promise<void>;
}> {
  if (options.port == null) {
    throw new Error('startHttpServer({ port }) is required. No default listen port is assumed.');
  }
  const Fastify = (await import('fastify')).default;
  const app = Fastify({ logger: false });
  await registerMcpOnFastify(app, options.config, {
    path: options.mcpPath,
    maxRequestBodySize: options.maxRequestBodySize,
    oauth: options.oauth,
    allowedHosts: options.allowedHosts,
    allowedOrigins: options.allowedOrigins,
    maxSessionsPerPrincipal: options.maxSessionsPerPrincipal,
    sessionIdleTimeoutMs: options.sessionIdleTimeoutMs,
    sessionEvictionMinIdleMs: options.sessionEvictionMinIdleMs,
    hostCheck: options.hostCheck,
    evictedTaskRetentionMs: options.evictedTaskRetentionMs,
    filterAnonymousDiscovery: options.filterAnonymousDiscovery,
  });

  const host = options.host ?? '0.0.0.0';
  const port = options.port;
  await app.listen({ host, port });

  return {
    app,
    close: async () => {
      await app.close();
    },
  };
}
