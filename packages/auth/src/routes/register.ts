import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { parseCookieHeader } from '@plumbus/core';
import type { NormalizedAuthRuntimeConfig } from '../config/types.js';
import type { ProviderAvailabilityMap } from '../providers/availability.js';
import type { DiscoveredProvider } from '../providers/discovery.js';
import { splitLoginQuery, type createLoginFlow } from '../flow/login-flow.js';
import type { SessionManager } from '../sessions/manager.js';
import { readSessionCookie, buildClearSessionCookieHeader } from '../sessions/cookie.js';
import { errorRedirectUrl, mapCallbackError, SECURITY_HEADERS } from './responses.js';
import { randomToken } from '../crypto/random.js';
import { isAuthStoreCapacityError } from '../stores/errors.js';
import { normalizeLoginStartLimit } from '../config/validate.js';
import {
  createLoginStartLimiter,
  isLoopbackOrPrivateIp,
  loginStartClient,
  type LoginStartLimitSettings,
} from './login-start-limit.js';

/** One-time operator warnings about the login-start limiter's client addressing. */
export const LoginStartLimitWarning = {
  /** Limiter enabled while Fastify `trustProxy` is not configured. */
  TrustProxyUnset: 'trust_proxy_unset',
  /**
   * First login start whose `request.ip` is a loopback / private / shared (CGNAT) /
   * link-local address (the directly connected proxy, or an inner proxy hop `trustProxy`
   * stopped at). Such an address is usually shared by all users, so it is not limited
   * unless `transactions.loginStartLimit.limitPrivateClients` is `true`.
   */
  PrivateClientNotLimited: 'private_client_not_limited',
  /**
   * First login start whose client address is absent or not an IP literal (a Unix-socket
   * listener, or a trusted proxy that forwards no usable client address). Every such
   * request would share one quota, so the limit is not applied to it, whatever `trustProxy`.
   */
  UnknownClientNotLimited: 'unknown_client_not_limited',
  /**
   * First 429 to a public peer whose request carries a forwarding header
   * (`X-Forwarded-For`, `Forwarded`, `X-Real-IP`) while `trustProxy` is not configured:
   * probably a CDN or proxy on a public address that all its users share.
   */
  ForwardedClientLimited: 'forwarded_client_limited',
} as const;

export type LoginStartLimitWarning =
  (typeof LoginStartLimitWarning)[keyof typeof LoginStartLimitWarning];

export interface AuthRouteDeps {
  config: NormalizedAuthRuntimeConfig;
  availability: ProviderAvailabilityMap;
  getDiscovered(providerId: string): DiscoveredProvider | undefined;
  loginFlow: ReturnType<typeof createLoginFlow>;
  sessions: SessionManager;
  resolveClientSecret(providerId: string): Promise<string>;
  emitAudit?: (event: string, metadata?: Record<string, unknown>) => void;
  /** Called when `transactions.loginStartLimit` refuses a login start. */
  onLoginRateLimited?: (providerId: string) => void;
  /**
   * Called once per warning kind, after the warning is logged with `console.warn`
   * (`[@plumbus/auth] …`), when the limiter's client addressing looks misconfigured.
   */
  onLoginStartLimitWarning?: (warning: LoginStartLimitWarning) => void;
  clock?: () => Date;
}

function applySecurityHeaders(reply: FastifyReply): void {
  for (const [key, value] of Object.entries(SECURITY_HEADERS)) {
    reply.header(key, value);
  }
}

function parseCookies(req: FastifyRequest): Record<string, string> {
  const header = req.headers.cookie;
  return typeof header === 'string' ? parseCookieHeader(header) : {};
}

function providerParam(req: FastifyRequest): string | undefined {
  const params = req.params as { provider?: string };
  return params.provider;
}

function callbackLogPath(base: string, providerId: string): string {
  return `${base}/callback/${providerId}`;
}

function replyLoginStartError(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof Error && error.message === 'provider_unavailable') {
    return reply.code(503).send({ error: 'provider_unavailable' });
  }
  if (error instanceof Error && error.message === 'login_context_unavailable') {
    return reply.code(503).send({ error: 'login_unavailable' });
  }
  return reply.code(400).send({ error: 'invalid_request' });
}

type TrustProxyState = 'configured' | 'unset' | 'unknown';

function isTrustProxyConfigured(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  return Boolean(value);
}

/**
 * Whether the Fastify instance was created with `trustProxy`.
 *
 * `app.initialConfig.trustProxy` is read first. Fastify 5 leaves `trustProxy` out of
 * `initialConfig`, so the server options Fastify keeps under its `fastify.options`
 * symbol are read next (instances created by `register` inherit it through the
 * prototype chain). If neither is available the state is `unknown` and the first login
 * request decides: Fastify only defines `request.ips` when `trustProxy` is set.
 */
export function readTrustProxyState(app: FastifyInstance): TrustProxyState {
  const initial = (app.initialConfig as { trustProxy?: unknown } | undefined)?.trustProxy;
  if (initial !== undefined) return isTrustProxyConfigured(initial) ? 'configured' : 'unset';
  for (let obj: object | null = app; obj; obj = Object.getPrototypeOf(obj)) {
    for (const symbol of Object.getOwnPropertySymbols(obj)) {
      if (symbol.description !== 'fastify.options') continue;
      const options = (obj as Record<symbol, unknown>)[symbol];
      if (typeof options !== 'object' || options === null) return 'unknown';
      return isTrustProxyConfigured((options as { trustProxy?: unknown }).trustProxy)
        ? 'configured'
        : 'unset';
    }
  }
  return 'unknown';
}

function formatWindow(windowMs: number): string {
  return windowMs % 60_000 === 0 ? `${windowMs / 60_000}m` : `${windowMs / 1000}s`;
}

function trustProxyUnsetMessage(settings: LoginStartLimitSettings): string {
  return (
    '[@plumbus/auth] transactions.loginStartLimit is enabled but Fastify trustProxy is not ' +
    'configured, so login starts are limited per TCP peer address (request.ip): ' +
    `${settings.max} per ${formatWindow(settings.windowMs)}. Peers on loopback/private/CGNAT/` +
    'link-local addresses (typically your own proxy or load balancer) are not limited unless ' +
    'transactions.loginStartLimit.limitPrivateClients is true. Behind a proxy or CDN on a ' +
    'public address every user shares its ' +
    'address and quota. Set Fastify trustProxy to the proxy address/CIDR or hop count ' +
    '(Plumbus: ServerConfig.trustProxy / TRUST_PROXY), tune transactions.loginStartLimit ' +
    '(max, window), or set it to false when an upstream gateway already rate-limits ' +
    '/auth/login. Ignore this if clients connect directly.'
  );
}

function privateClientNotLimitedMessage(ip: string): string {
  return (
    `[@plumbus/auth] transactions.loginStartLimit is not applied to login starts from ` +
    `loopback/private address ${ip}: such an address is usually a proxy or load balancer ` +
    'shared by all users (directly connected, or an inner hop Fastify trustProxy stopped ' +
    'at). Public client addresses are still limited. To limit private clients too, configure ' +
    'trustProxy so request.ip is the real client and set ' +
    'transactions.loginStartLimit.limitPrivateClients: true. Logged once.'
  );
}

function unknownClientNotLimitedMessage(): string {
  return (
    '[@plumbus/auth] transactions.loginStartLimit is not applied to login starts without a ' +
    'usable client address (request.ip is absent or not an IP address, e.g. a Unix-socket ' +
    'listener or a proxy that forwards no client address): they would all share one quota. ' +
    'Have the proxy forward the client address (X-Forwarded-For) and set Fastify trustProxy ' +
    'so the limit applies per client. Logged once.'
  );
}

function forwardedClientLimitedMessage(ip: string): string {
  return (
    `[@plumbus/auth] transactions.loginStartLimit returned 429 to ${ip}, whose request carries ` +
    'a forwarding header (X-Forwarded-For / Forwarded / X-Real-IP) while Fastify trustProxy is ' +
    'not configured. If this is your CDN or proxy, all its users share one quota: set Fastify ' +
    'trustProxy (Plumbus: ServerConfig.trustProxy / TRUST_PROXY), or tune or disable ' +
    'transactions.loginStartLimit. Logged once.'
  );
}

function hasForwardingHeader(req: FastifyRequest): boolean {
  return (
    req.headers['x-forwarded-for'] !== undefined ||
    req.headers.forwarded !== undefined ||
    req.headers['x-real-ip'] !== undefined
  );
}

export function registerAuthRoutes(app: FastifyInstance, deps: AuthRouteDeps): void {
  const { config } = deps;
  const nowFn = deps.clock ?? (() => new Date());
  const base = config.basePath;

  function applicationRedirect(path: string): string {
    const { origin } = config.applicationBaseUrl;
    // Prefix the validated path directly. Even a legacy transaction whose normalized
    // path starts with // must never supply the destination host.
    return origin === config.externalBaseUrl.origin && !path.startsWith('//')
      ? path
      : `${origin}${path}`;
  }

  // One limiter per registered runtime; never shared across applications.
  // Absent (a hand-built normalized config) means the defaults, like an absent raw option.
  const limitSettings =
    config.transactions.loginStartLimit === undefined
      ? normalizeLoginStartLimit(undefined)
      : config.transactions.loginStartLimit;
  const loginStartLimiter = limitSettings ? createLoginStartLimiter(limitSettings) : undefined;

  const warned = new Set<LoginStartLimitWarning>();
  function warnOnce(warning: LoginStartLimitWarning, message: string): void {
    if (warned.has(warning)) return;
    warned.add(warning);
    console.warn(message);
    deps.onLoginStartLimitWarning?.(warning);
  }

  let trustProxy: TrustProxyState = limitSettings ? readTrustProxyState(app) : 'unknown';
  if (limitSettings && trustProxy === 'unset') {
    warnOnce(LoginStartLimitWarning.TrustProxyUnset, trustProxyUnsetMessage(limitSettings));
  }

  /**
   * Pre-creation abuse control: refuse the login start before any resolver hook runs or
   * any login transaction is written. Returns true when the reply has been sent.
   */
  function refuseIfRateLimited(
    req: FastifyRequest,
    reply: FastifyReply,
    providerId: string,
    client: ReturnType<typeof loginStartClient>,
  ) {
    if (!loginStartLimiter || !limitSettings) return false;
    if (trustProxy === 'unknown') {
      trustProxy = (req as { ips?: unknown }).ips === undefined ? 'unset' : 'configured';
      if (trustProxy === 'unset') {
        warnOnce(LoginStartLimitWarning.TrustProxyUnset, trustProxyUnsetMessage(limitSettings));
      }
    }
    if (client.key === 'unknown') {
      // No usable client address (Unix socket, or a proxy that forwards none): all users
      // would share one bucket, so the limit cannot tell a flood from normal traffic.
      warnOnce(LoginStartLimitWarning.UnknownClientNotLimited, unknownClientNotLimitedMessage());
      return false;
    }
    // A loopback/private `request.ip` is usually shared infrastructure: the proxy itself
    // (no trustProxy, or trustProxy that resolved no forwarded hop) or an inner proxy hop
    // that trustProxy stopped at. It cannot be told apart from one intranet client, so it
    // is not limited unless `limitPrivateClients` opts in.
    if (!limitSettings.limitPrivateClients && isLoopbackOrPrivateIp(req.ip)) {
      // A directly connected private peer (no trustProxy, or trustProxy that forwarded
      // nothing) is indistinguishable from a shared proxy: limiting it would refuse
      // legitimate users, so it is not limited (warned once).
      warnOnce(
        LoginStartLimitWarning.PrivateClientNotLimited,
        privateClientNotLimitedMessage(req.ip),
      );
      return false;
    }
    const decision = loginStartLimiter.take(client, nowFn().getTime());
    if (decision.allowed) return false;
    deps.onLoginRateLimited?.(providerId);
    if (trustProxy !== 'configured' && hasForwardingHeader(req)) {
      warnOnce(
        LoginStartLimitWarning.ForwardedClientLimited,
        forwardedClientLimitedMessage(req.ip),
      );
    }
    reply
      .code(429)
      .header('Retry-After', String(decision.retryAfterSeconds))
      .send({ error: 'too_many_login_attempts' });
    return true;
  }

  app.get(`${base}/providers`, async (_req, reply) => {
    applySecurityHeaders(reply);
    const providers = Object.entries(config.providers)
      .filter(([, reg]) => reg.discoverable)
      .map(([id, reg]) => ({
        id,
        label: reg.display?.label ?? id,
        loginUrl: `${base}/login/${id}`,
        available: deps.availability.get(id) === 'available',
      }));
    return reply.send({ providers });
  });

  app.get(`${base}/login`, async (req, reply) => {
    applySecurityHeaders(reply);
    if (!config.defaultProvider) {
      return reply.code(404).send({ error: 'no_default_provider' });
    }
    const client = loginStartClient(req.ip);
    if (refuseIfRateLimited(req, reply, config.defaultProvider, client)) {
      return reply;
    }
    const split = splitLoginQuery(
      req.query as Record<string, string | undefined>,
      config.loginContext?.params ?? [],
    );
    try {
      const result = await deps.loginFlow.startLogin({
        providerId: config.defaultProvider,
        returnTo: split.returnTo,
        query: {},
        contextParams: split.contextParams,
        cookies: parseCookies(req),
        clientBucket: client.fairnessBucket,
      });
      if (result.bindingCookie) {
        reply.header('Set-Cookie', result.bindingCookie);
      }
      deps.emitAudit?.('auth.login.started', { providerId: config.defaultProvider });
      return reply.redirect(result.redirectUrl);
    } catch (error) {
      return replyLoginStartError(reply, error);
    }
  });

  app.get(`${base}/login/:provider`, async (req, reply) => {
    applySecurityHeaders(reply);
    const providerId = providerParam(req);
    if (!providerId || !config.providers[providerId]) {
      return reply.code(404).send({ error: 'unknown_provider' });
    }
    const client = loginStartClient(req.ip);
    if (refuseIfRateLimited(req, reply, providerId, client)) {
      return reply;
    }
    const split = splitLoginQuery(
      req.query as Record<string, string | undefined>,
      config.loginContext?.params ?? [],
    );
    try {
      const result = await deps.loginFlow.startLogin({
        providerId,
        returnTo: split.returnTo,
        query: split.providerParams,
        contextParams: split.contextParams,
        cookies: parseCookies(req),
        clientBucket: client.fairnessBucket,
      });
      if (result.bindingCookie) {
        reply.header('Set-Cookie', result.bindingCookie);
      }
      deps.emitAudit?.('auth.login.started', { providerId });
      return reply.redirect(result.redirectUrl);
    } catch (error) {
      return replyLoginStartError(reply, error);
    }
  });

  app.get(`${base}/callback/:provider`, async (req, reply) => {
    applySecurityHeaders(reply);
    const providerId = providerParam(req);
    if (!providerId || !config.providers[providerId]) {
      return reply.code(400).send({ error: 'unknown_provider' });
    }
    req.log.info({ path: callbackLogPath(base, providerId) }, 'auth callback');
    const requestId = randomToken();
    try {
      const url = new URL(req.url, config.externalBaseUrl);
      const result = await deps.loginFlow.handleCallback({
        providerId,
        query: url.searchParams,
        cookies: parseCookies(req),
      });
      reply.header('Set-Cookie', result.setCookie);
      deps.emitAudit?.('auth.login.succeeded', { providerId, requestId });
      return reply.redirect(applicationRedirect(result.returnTo), 303);
    } catch (error) {
      const code = mapCallbackError(error);
      if (error instanceof Error && error.message === 'login_cancelled') {
        deps.emitAudit?.('auth.login.cancelled', { providerId, requestId });
      } else if (error instanceof Error && error.message === 'login_denied') {
        deps.emitAudit?.('auth.login.denied', { providerId, requestId });
      } else if (isAuthStoreCapacityError(error)) {
        deps.emitAudit?.('auth.login.failed', {
          providerId,
          requestId,
          reason: 'session_store_capacity',
        });
      } else {
        deps.emitAudit?.('auth.login.failed', { providerId, requestId });
      }
      const path = errorRedirectUrl(config.errorPath, code, requestId);
      return reply.redirect(applicationRedirect(path), 303);
    }
  });

  app.get(`${base}/session`, async (req, reply) => {
    applySecurityHeaders(reply);
    const cookies = parseCookies(req);
    const now = nowFn();
    const inspected = deps.sessions.inspectSession
      ? await deps.sessions.inspectSession({
          cookies,
          method: 'GET',
          now,
        })
      : {
          result: await deps.sessions.authenticateSession({
            cookies,
            method: 'GET',
            now,
          }),
        };
    const authResult = inspected.result;
    if (authResult.status === 'unavailable') {
      return reply.code(503).send({ error: 'authentication_unavailable' });
    }
    if (authResult.status !== 'authenticated') {
      if (authResult.status === 'anonymous' && authResult.clearCookieHeader) {
        reply.header('Set-Cookie', authResult.clearCookieHeader);
      }
      return reply.send({ authenticated: false });
    }
    const cookieValue = cookies[config.session.cookieName];
    const csrfToken =
      inspected.csrfToken !== undefined
        ? inspected.csrfToken
        : await deps.sessions.getCsrfForCookie(cookieValue, now);
    const expiresAt =
      inspected.expiresAt !== undefined
        ? inspected.expiresAt
        : await deps.sessions.getSessionExpiry(cookieValue, now);
    return reply.send({
      authenticated: true,
      user: {
        userId: authResult.auth.userId,
        roles: authResult.auth.roles,
        scopes: authResult.auth.scopes,
        tenantId: authResult.auth.tenantId,
        provider: authResult.auth.provider,
        providerId: authResult.auth.providerId,
        authenticatedAt: authResult.auth.authenticatedAt?.toISOString(),
      },
      csrfToken: csrfToken ?? null,
      expiresAt: (expiresAt ?? authResult.auth.authenticatedAt ?? new Date()).toISOString(),
    });
  });

  app.post(`${base}/logout`, async (req, reply) => {
    applySecurityHeaders(reply);
    const cookies = parseCookies(req);
    const logout = await deps.sessions.prepareLogout({
      cookies,
      origin: typeof req.headers.origin === 'string' ? req.headers.origin : undefined,
      csrfToken:
        typeof req.headers['x-csrf-token'] === 'string' ? req.headers['x-csrf-token'] : undefined,
      now: nowFn(),
    });
    if (logout.status === 'csrf_failed') {
      return reply.code(403).send({ error: 'csrf_failed' });
    }

    const cookieValue = readSessionCookie(cookies, config.session.cookieName);
    await deps.sessions.deleteSession(logout.cookieValue ?? cookieValue);
    reply.header('Set-Cookie', buildClearSessionCookieHeader(config));
    deps.emitAudit?.('auth.logout', {});

    let providerLogoutUrl: string | undefined;
    if (logout.hadLiveSession && logout.providerId) {
      const reg = config.providers[logout.providerId];
      const discovered = deps.getDiscovered(logout.providerId);
      if (reg?.providerLogout && discovered) {
        const built = reg.integration?.buildProviderLogoutUrl?.({
          metadata: { endSessionEndpoint: discovered.metadata.endSessionEndpoint },
          clientId: reg.clientId,
          logoutUri: new URL(reg.providerLogout.returnTo, config.applicationBaseUrl).toString(),
        });
        if (built) {
          providerLogoutUrl = built.toString();
        }
      }
    }

    return reply.send({
      loggedOut: true,
      ...(providerLogoutUrl ? { providerLogoutUrl } : {}),
    });
  });
}
