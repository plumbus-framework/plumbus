import { randomUUID } from 'node:crypto';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import type { AuthContext } from '@plumbus/core';
import { buildMcpManifest } from '@plumbus/core/mcp';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { anonymousAuthContext, buildManifestFor } from '../tool-visibility.js';
import type { McpServerConfig } from '../types.js';
import {
  insufficientScopeChallenge,
  type McpOAuthOptions,
  missingScopeRequirement,
  protectedResourceMetadata,
  type ResolvedMcpOAuth,
  resolveMcpOAuth,
  unauthorizedChallenge,
} from './oauth.js';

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
   * Upper bound, in bytes, on a request body sent to the MCP path. When set it is
   * applied as the Fastify route `bodyLimit` (413 above it) and as the SDK
   * transport's `maxRequestBodySize`. When omitted the Fastify instance's
   * `bodyLimit` applies (Fastify default 1 MiB).
   */
  maxRequestBodySize?: number;
  /**
   * Stateful mode only: close a session after this many ms with no request in
   * flight. Default off — sessions live until the client sends DELETE or the app
   * closes. Set it on servers reachable by many clients so abandoned sessions are
   * released; clients get `404 Session not found` and re-initialize.
   */
  sessionIdleTimeoutMs?: number;
  /**
   * Stateful mode only: maximum number of concurrent sessions kept in memory
   * before rejecting new `initialize` requests (default: `1_000`).
   */
  maxSessions?: number;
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

interface McpHttpSession {
  transport: StreamableHTTPServerTransport;
  server: Server;
  principal: string;
  inFlight: number;
  idleTimer?: ReturnType<typeof setTimeout>;
}

/** Sessions are bound to the authenticated user + tenant that initialized them. */
function principalKey(auth: AuthContext): string {
  return JSON.stringify([auth.userId ?? null, auth.tenantId ?? null]);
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
      'Configure `oauth` (anonymous callers then see only public tools) or set ' +
      '`requireDiscoveryAuth: true`. The next minor line will stop listing tools to anonymous callers.',
  );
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
  config: McpServerConfig,
  mcpOptions: RegisterMcpOnFastifyOptions = {},
): Promise<{ server: Server; transport: StreamableHTTPServerTransport }> {
  const { createMcpServer, createMcpServerForCaller, releaseMcpSessionTasks } = await import(
    '../server.js'
  );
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

  // Validates the config eagerly (e.g. maxToolInputElements) and keeps the
  // historical `{ server, transport }` return shape.
  const compatServer = createMcpServer(config);
  const compatTransport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    maxRequestBodySize,
  });
  await compatServer.connect(compatTransport);

  const sessionIdleTimeoutMs = mcpOptions.sessionIdleTimeoutMs;
  if (
    sessionIdleTimeoutMs !== undefined &&
    !(Number.isFinite(sessionIdleTimeoutMs) && sessionIdleTimeoutMs > 0)
  ) {
    throw new RangeError(
      `sessionIdleTimeoutMs must be a positive number of ms, got ${String(sessionIdleTimeoutMs)}`,
    );
  }

  const maxSessions = mcpOptions.maxSessions ?? 1_000;
  if (!(Number.isInteger(maxSessions) && maxSessions > 0)) {
    throw new RangeError(`maxSessions must be a positive integer, got ${String(maxSessions)}`);
  }

  const sessions = new Map<string, McpHttpSession>();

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
    session.inFlight++;
    if (session.idleTimer) clearTimeout(session.idleTimer);
    session.idleTimer = undefined;
    reply.raw.once('close', () => {
      session.inFlight = Math.max(0, session.inFlight - 1);
      armIdleTimer(session);
    });
  };

  /** Evict the least-recently-used idle session (`inFlight === 0`) when at capacity. */
  const evictOldestIdleSession = (): boolean => {
    for (const [id, candidate] of sessions) {
      if (candidate.inFlight > 0) continue;
      if (candidate.idleTimer) {
        clearTimeout(candidate.idleTimer);
        candidate.idleTimer = undefined;
      }
      sessions.delete(id);
      releaseMcpSessionTasks(id);
      void candidate.transport.close().catch(() => {});
      void candidate.server.close().catch(() => {});
      return true;
    }
    return false;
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
      releaseMcpSessionTasks(id);
    }
    await Promise.allSettled(entries.map(([, s]) => s.transport.close()));
    await compatServer.close().catch(() => {});
  });

  const routeOptions = maxRequestBodySize !== undefined ? { bodyLimit: maxRequestBodySize } : {};

  app.all(path, routeOptions, async (request, reply) => {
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
      // Reuse the already-authenticated principal when the SDK invokes authenticate() with
      // the exact same Authorization header to avoid verifying the token twice per request.
      const statelessConfig: McpServerConfig = {
        ...config,
        authAdapter: {
          ...config.authAdapter,
          authenticate: async (h) => (h === header ? auth : config.authAdapter.authenticate(h)),
        },
      };
      const server = await createMcpServerForCaller(statelessConfig, auth);
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        maxRequestBodySize,
      });
      reply.raw.on('close', () => {
        void transport.close().catch(() => {});
        void server.close().catch(() => {});
      });
      await server.connect(transport);
      // Tell Fastify we're taking over the response; the MCP transport
      // writes directly to reply.raw and will end the response itself.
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
      reply.hijack();
      await session.transport.handleRequest(request.raw, reply.raw, request.body);
      return;
    }

    if (request.method !== 'POST' || !isInitializeBody(request.body)) {
      return sendJsonRpcError(reply, 400, -32000, 'Bad Request: No valid session ID provided');
    }

    if (sessions.size >= maxSessions && !evictOldestIdleSession()) {
      return sendJsonRpcError(reply, 503, -32000, 'Too many active MCP sessions');
    }

    const principal = principalKey(auth);
    // One server per session, created after auth: instructions are resolved for its principal.
    const server = await createMcpServerForCaller(config, auth);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      maxRequestBodySize,
      onsessioninitialized: (id) => {
        const session: McpHttpSession = { transport, server, principal, inFlight: 0 };
        sessions.set(id, session);
        trackRequest(session, reply);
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
      releaseMcpSessionTasks(id);
    };
    await server.connect(transport);
    reply.hijack();
    await transport.handleRequest(request.raw, reply.raw, request.body);
  });

  if (oauth) {
    const metadata = protectedResourceMetadata(oauth);
    for (const metadataPath of oauth.metadataPaths) {
      app.get(metadataPath, async (_request, reply) => {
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

  app.get(discoveryPath, async (request, reply) => {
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

    let manifest: ReturnType<typeof buildMcpManifest>;
    if (auth) {
      manifest = await buildManifestFor(config, auth);
    } else if (oauth) {
      manifest = await buildManifestFor(config, anonymousAuthContext());
    } else {
      // Documented legacy behavior: callers without a valid token get the full list.
      if (!warnedAnonymousDiscovery && process.env.NODE_ENV === 'production') {
        warnedAnonymousDiscovery = true;
        warnAnonymousDiscovery();
      }
      manifest = buildMcpManifest(config.registry);
    }
    await reply.send({ manifest, auth: authHints });
  });

  return { server: compatServer, transport: compatTransport };
}

export interface StartHttpServerOptions {
  config: McpServerConfig;
  port?: number;
  host?: string;
  mcpPath?: string;
  /** Forwarded to `registerMcpOnFastify` — see `RegisterMcpOnFastifyOptions.maxRequestBodySize`. */
  maxRequestBodySize?: number;
  /** Forwarded to `registerMcpOnFastify` — see `RegisterMcpOnFastifyOptions.oauth`. */
  oauth?: McpOAuthOptions;
}

/** Standalone Fastify server exposing MCP over Streamable HTTP. */
export async function startHttpServer(options: StartHttpServerOptions): Promise<{
  app: FastifyInstance;
  close: () => Promise<void>;
}> {
  const Fastify = (await import('fastify')).default;
  const app = Fastify({ logger: false });
  await registerMcpOnFastify(app, options.config, {
    path: options.mcpPath,
    maxRequestBodySize: options.maxRequestBodySize,
    oauth: options.oauth,
  });

  const host = options.host ?? '0.0.0.0';
  const port = options.port ?? 3001;
  await app.listen({ host, port });

  return {
    app,
    close: async () => {
      await app.close();
    },
  };
}
