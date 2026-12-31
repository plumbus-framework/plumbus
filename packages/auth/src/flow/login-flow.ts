import { LOGIN_CONTEXT_TYPE_MAX_BYTES } from '../config/constants.js';
import type { LoginContextRequest, NormalizedAuthRuntimeConfig } from '../config/types.js';
import { validateProviderParams } from '../providers/registry.js';
import type { DiscoveredProvider } from '../providers/discovery.js';
import type { LoginTransactionPayload, TransactionManager } from '../transactions/manager.js';
import { resolveBindingRaw } from '../transactions/manager.js';
import type { SessionManager } from '../sessions/manager.js';
import type { AuthLoginApplicationContext, VerifiedExternalIdentity } from '../resolvers/types.js';
import { executeResolveIdentity, withTimeout } from '../resolvers/execute.js';
import * as client from 'openid-client';
import { withCallbackReturnTo } from '../routes/responses.js';

function containsForbiddenReturnToChars(value: string): boolean {
  if (/\s/.test(value)) {
    return true;
  }
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

export function validateReturnTo(
  returnTo: string | undefined,
  defaultReturnPath: string,
  applicationBaseUrl: URL,
): string {
  const path = returnTo ?? defaultReturnPath;
  if (!path.startsWith('/') || path.startsWith('//')) {
    throw new Error('invalid returnTo');
  }
  if (path.includes('\\') || path.includes('://')) {
    throw new Error('invalid returnTo');
  }
  if (containsForbiddenReturnToChars(path)) {
    throw new Error('invalid returnTo');
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    throw new Error('invalid returnTo');
  }
  if (decoded.startsWith('//') || decoded.includes('://') || decoded.includes('\\')) {
    throw new Error('invalid returnTo');
  }
  if (containsForbiddenReturnToChars(decoded)) {
    throw new Error('invalid returnTo');
  }

  const resolved = new URL(path, applicationBaseUrl);
  if (resolved.origin !== applicationBaseUrl.origin) {
    throw new Error('invalid returnTo');
  }
  const basePath = applicationBaseUrl.pathname.replace(/\/$/, '');
  if (basePath && !resolved.pathname.startsWith(basePath)) {
    throw new Error('invalid returnTo');
  }

  return `${resolved.pathname}${resolved.search}`;
}

/**
 * Splits a login request query into the `returnTo` path, the parameters forwarded to
 * the identity provider, and the application-owned login-context parameters.
 *
 * Context parameters are removed before provider parameter validation, so declaring a
 * parameter under `loginContext.params` both stops it from being rejected as an unknown
 * provider parameter and guarantees it is never appended to the authorization URL.
 */
export function splitLoginQuery(
  query: Readonly<Record<string, string | undefined>>,
  contextParams: readonly string[],
): {
  returnTo?: string;
  providerParams: Record<string, string>;
  contextParams: Record<string, string>;
} {
  const providerParams: Record<string, string> = {};
  const context: Record<string, string> = {};
  let returnTo: string | undefined;

  for (const [key, value] of Object.entries(query)) {
    if (value === undefined) {
      continue;
    }
    if (key === 'returnTo') {
      returnTo = value;
    } else if (contextParams.includes(key)) {
      context[key] = value;
    } else {
      providerParams[key] = value;
    }
  }

  return { returnTo, providerParams, contextParams: context };
}

const SINGLE_VALUE_CALLBACK_PARAMS = ['code', 'state', 'error', 'iss'] as const;

/**
 * Validates an application-supplied login context and returns a frozen, JSON-only copy.
 *
 * Throws `invalid_login_context` when the shape is wrong, the data is not
 * JSON-serializable, or the serialized context exceeds `maxBytes`.
 */
export function normalizeApplicationContext(
  context: AuthLoginApplicationContext,
  maxBytes: number,
): AuthLoginApplicationContext {
  if (typeof context !== 'object' || context === null || Array.isArray(context)) {
    throw new Error('invalid_login_context');
  }
  if (typeof context.type !== 'string' || context.type.length === 0) {
    throw new Error('invalid_login_context');
  }
  if (Buffer.byteLength(context.type, 'utf8') > LOGIN_CONTEXT_TYPE_MAX_BYTES) {
    throw new Error('invalid_login_context');
  }

  const serializedType = JSON.stringify(context.type);
  const typeBytes = Buffer.byteLength(serializedType, 'utf8');
  let data: Record<string, unknown> | undefined;
  let totalBytes = 9 + typeBytes; // {"type":<serializedType>}
  if (context.data !== undefined) {
    if (typeof context.data !== 'object' || context.data === null || Array.isArray(context.data)) {
      throw new Error('invalid_login_context');
    }
    let serializedData: string | undefined;
    try {
      serializedData = JSON.stringify(context.data);
    } catch {
      throw new Error('invalid_login_context');
    }
    if (serializedData === undefined) {
      throw new Error('invalid_login_context');
    }
    totalBytes = 17 + typeBytes + Buffer.byteLength(serializedData, 'utf8'); // {"type":...,"data":...}
    if (totalBytes > maxBytes) {
      throw new Error('invalid_login_context');
    }
    data = JSON.parse(serializedData) as Record<string, unknown>;
  } else if (totalBytes > maxBytes) {
    throw new Error('invalid_login_context');
  }

  const normalized: AuthLoginApplicationContext = {
    type: context.type,
    ...(data ? { data } : {}),
  };
  return Object.freeze(normalized);
}

/**
 * Invokes the application `loginContext.resolve` hook under the resolver timeout budget.
 *
 * A hook failure or timeout throws `login_context_unavailable` — login fails closed rather
 * than silently downgrading an admission-bearing login to an anonymous one.
 */
async function resolveApplicationContext(
  config: NormalizedAuthRuntimeConfig,
  request: LoginContextRequest,
): Promise<AuthLoginApplicationContext | undefined> {
  const loginContext = config.loginContext;
  if (!loginContext) {
    return undefined;
  }

  let resolved: AuthLoginApplicationContext | undefined;
  try {
    resolved = await withTimeout(
      Promise.resolve(
        loginContext.resolve({
          providerId: request.providerId,
          returnTo: request.returnTo,
          params: Object.freeze({ ...request.params }),
          cookies: request.cookies,
        }),
      ),
      config.resolverTimeoutMs,
    );
  } catch {
    throw new Error('login_context_unavailable');
  }

  if (resolved === undefined || resolved === null) {
    return undefined;
  }
  return normalizeApplicationContext(resolved, loginContext.maxBytes);
}

export interface LoginFlowDeps {
  config: NormalizedAuthRuntimeConfig;
  transactions: TransactionManager;
  sessions: SessionManager;
  getDiscovered(providerId: string): DiscoveredProvider | undefined;
  resolveClientSecret(providerId: string): Promise<string>;
  clock?: () => Date;
}

export function createLoginFlow(deps: LoginFlowDeps) {
  const nowFn = deps.clock ?? (() => new Date());

  return {
    async startLogin(input: {
      providerId: string;
      returnTo?: string;
      query: Record<string, string>;
      contextParams?: Readonly<Record<string, string>>;
      cookies: Readonly<Record<string, string>>;
      /** Network group of the client (IPv4 address / IPv6 /48) for fair store eviction. */
      clientBucket?: string;
    }) {
      const provider = deps.config.providers[input.providerId];
      if (!provider) {
        throw new Error('unknown_provider');
      }
      const discovered = deps.getDiscovered(input.providerId);
      if (!discovered) {
        throw new Error('provider_unavailable');
      }

      const returnPath = validateReturnTo(
        input.returnTo,
        deps.config.defaultReturnPath,
        deps.config.applicationBaseUrl,
      );
      const paramResult = validateProviderParams(provider.integration, input.query);
      if (!paramResult.ok) {
        throw new Error('invalid_provider_params');
      }

      const applicationContext = await resolveApplicationContext(deps.config, {
        providerId: input.providerId,
        returnTo: returnPath,
        params: input.contextParams ?? {},
        cookies: input.cookies,
      });

      const binding = resolveBindingRaw(input.cookies, deps.config);
      const tx = await deps.transactions.createTransaction({
        providerId: input.providerId,
        returnTo: returnPath,
        providerParams: { ...paramResult.params },
        ...(applicationContext ? { applicationContext } : {}),
        bindingRaw: binding.bindingRaw,
        ...(binding.setCookie ? { isNewBinding: true } : {}),
        ...(input.clientBucket ? { clientBucket: input.clientBucket } : {}),
        now: nowFn(),
      });

      const redirectUri = new URL(
        `${deps.config.basePath}/callback/${input.providerId}`,
        deps.config.externalBaseUrl,
      ).toString();
      const authUrl = new URL(discovered.metadata.authorizationEndpoint);
      authUrl.searchParams.set('client_id', provider.clientId);
      authUrl.searchParams.set('redirect_uri', redirectUri);
      authUrl.searchParams.set('response_type', 'code');
      authUrl.searchParams.set('response_mode', 'query');
      authUrl.searchParams.set('scope', provider.scopes.join(' '));
      authUrl.searchParams.set('state', tx.state);
      authUrl.searchParams.set('nonce', tx.nonce);
      authUrl.searchParams.set('code_challenge', tx.codeChallenge);
      authUrl.searchParams.set('code_challenge_method', 'S256');
      for (const [key, value] of Object.entries(paramResult.params)) {
        authUrl.searchParams.set(key, value);
      }

      return {
        redirectUrl: authUrl.toString(),
        bindingCookie: binding.setCookie,
      };
    },

    async handleCallback(input: {
      providerId: string;
      query: URLSearchParams;
      cookies: Readonly<Record<string, string>>;
    }) {
      for (const key of SINGLE_VALUE_CALLBACK_PARAMS) {
        if (input.query.getAll(key).length > 1) {
          throw new Error('duplicate_query_params');
        }
      }
      if (input.query.has('code') && input.query.has('error')) {
        throw new Error('code_and_error');
      }
      for (const forbidden of ['id_token', 'access_token', 'token']) {
        if (input.query.has(forbidden)) {
          throw new Error('front_channel_token');
        }
      }

      const bindingCookieName =
        deps.config.environment === 'production'
          ? '__Host-plumbus_auth_binding'
          : 'plumbus_auth_binding';

      const providerError = input.query.get('error');
      if (providerError) {
        const failure = new Error(
          providerError === 'access_denied' ? 'login_cancelled' : 'provider_unavailable',
        );
        // errorReturnToParam: the login is over either way, so its one-use transaction is consumed
        // here to learn where the person was going.
        const state = input.query.get('state');
        const bindingRaw = input.cookies[bindingCookieName];
        if (deps.config.errorReturnToParam && state && bindingRaw) {
          const abandoned = await deps.transactions
            .consumeTransaction({ state, bindingRaw, providerId: input.providerId, now: nowFn() })
            .catch(() => null);
          if (abandoned) throw withCallbackReturnTo(failure, abandoned.returnTo);
        }
        throw failure;
      }

      const code = input.query.get('code');
      const state = input.query.get('state');
      if (!code || !state) {
        throw new Error('login_failed');
      }

      const provider = deps.config.providers[input.providerId];
      const discovered = deps.getDiscovered(input.providerId);
      if (!provider || !discovered) {
        throw new Error('provider_unavailable');
      }

      const iss = input.query.get('iss');
      if (iss && iss !== provider.issuer) {
        throw new Error('issuer_mismatch');
      }

      const bindingRaw = input.cookies[bindingCookieName];
      if (!bindingRaw) {
        throw new Error('login_failed');
      }

      const payload = await deps.transactions.consumeTransaction({
        state,
        bindingRaw,
        providerId: input.providerId,
        now: nowFn(),
      });
      if (!payload) {
        throw new Error('login_failed');
      }
      try {
        return await completeCallback(input, provider, discovered, payload);
      } catch (error) {
        throw deps.config.errorReturnToParam
          ? withCallbackReturnTo(error, payload.returnTo)
          : error;
      }
    },
  };

  async function completeCallback(
    input: { providerId: string; query: URLSearchParams },
    provider: NonNullable<NormalizedAuthRuntimeConfig['providers'][string]>,
    discovered: DiscoveredProvider,
    payload: LoginTransactionPayload,
  ): Promise<{ returnTo: string; setCookie: string }> {
    const redirectUri = new URL(
      `${deps.config.basePath}/callback/${input.providerId}`,
      deps.config.externalBaseUrl,
    );
    const currentUrl = new URL(
      `${redirectUri.pathname}${input.query.toString() ? `?${input.query.toString()}` : ''}`,
      deps.config.externalBaseUrl,
    );
    const grantOptions: Record<string, unknown> = {
      pkceCodeVerifier: payload.pkceVerifier,
      expectedNonce: payload.nonce,
      expectedState: payload.state,
    };
    if (deps.config.environment === 'development') {
      grantOptions.execute = [client.allowInsecureRequests];
    }
    const tokens = await client.authorizationCodeGrant(discovered.config, currentUrl, grantOptions);

    const claims = tokens.claims();
    if (!claims?.sub) {
      throw new Error('login_failed');
    }

    let userInfoClaims: Record<string, unknown> | undefined;
    if (provider.fetchUserInfo && discovered.metadata.userinfoEndpoint) {
      const userinfo = await client.fetchUserInfo(
        discovered.config,
        tokens.access_token ?? '',
        claims.sub,
      );
      if (userinfo.sub !== claims.sub) {
        throw new Error('userinfo_sub_mismatch');
      }
      userInfoClaims = userinfo as unknown as Record<string, unknown>;
    }

    const identity: VerifiedExternalIdentity = {
      providerId: input.providerId,
      issuer: provider.issuer,
      subject: claims.sub,
      idTokenClaims: claims as unknown as Record<string, unknown>,
      userInfoClaims,
      providerAuthenticatedAt: claims.auth_time
        ? new Date(Number(claims.auth_time) * 1000)
        : undefined,
      acr: typeof claims.acr === 'string' ? claims.acr : undefined,
      amr: Array.isArray(claims.amr) ? (claims.amr as string[]) : undefined,
    };

    const admission = await executeResolveIdentity(
      deps.config.resolveIdentity,
      identity,
      deps.config.resolverTimeoutMs,
      { applicationContext: payload.applicationContext },
    );
    if (admission.status === 'temporary') {
      throw new Error('provider_unavailable');
    }
    if (admission.status === 'denied') {
      throw new Error('login_denied');
    }

    const session = await deps.sessions.createSession({
      userId: admission.userId,
      providerId: input.providerId,
      issuer: provider.issuer,
      subject: claims.sub,
      acr: identity.acr,
      amr: identity.amr,
      providerAuthenticatedAt: identity.providerAuthenticatedAt,
      now: nowFn(),
    });

    return {
      returnTo: payload.returnTo,
      setCookie: session.setCookie,
    };
  }
}
