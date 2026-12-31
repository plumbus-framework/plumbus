import type { AuditWriter } from '@plumbus/core';
import type { SecretSource, StorageProtectionConfig } from '../crypto/protection.js';
import type { OidcProviderIntegration } from '../providers/integration.js';
import type {
  AuthLoginApplicationContext,
  ResolveAuthorization,
  ResolveIdentity,
} from '../resolvers/types.js';
import type { LoginTransactionStore, SessionStore } from '../stores/types.js';

export type Duration = string;

/**
 * Server-side view of a login-initiation request, passed to `loginContext.resolve`.
 *
 * `params` contains only the query parameters the application declared under
 * `loginContext.params` — those are stripped from the request before provider
 * parameter validation, so they are never forwarded to the identity provider.
 */
export interface LoginContextRequest {
  providerId: string;
  returnTo: string;
  params: Readonly<Record<string, string>>;
  cookies: Readonly<Record<string, string>>;
}

export type ResolveLoginContext = (
  request: LoginContextRequest,
) => Promise<AuthLoginApplicationContext | undefined> | AuthLoginApplicationContext | undefined;

export const CookieSameSite = {
  Lax: 'Lax',
  Strict: 'Strict',
} as const;

export type CookieSameSite = (typeof CookieSameSite)[keyof typeof CookieSameSite];

export interface AuthRuntimeConfig {
  applicationId: string;
  externalBaseUrl: string;
  applicationBaseUrl: string;
  basePath?: string;
  defaultReturnPath: string;
  errorPath: string;
  environment: 'development' | 'production';

  session: {
    ttl: Duration;
    cookieName?: string;
    maxSessionsPerUser?: number;
    sameSite?: CookieSameSite;
  };

  transactions?: {
    ttl?: Duration;
    maxOutstandingPerBrowser?: number;
    /**
     * Per-client limit on `GET /auth/login[/:provider]`, checked before a login
     * transaction is created. Clients are keyed by Fastify `request.ip` (IPv6 by /64),
     * so configure `trustProxy` behind a proxy. `false` disables it (only when an
     * upstream gateway already rate-limits these routes).
     * Defaults: `{ max: 60, window: '1m', maxTrackedClients: 10_000, overflowMax: 600 }`.
     */
    loginStartLimit?: false | LoginStartLimitConfig;
  };

  loginContext?: {
    resolve: ResolveLoginContext;
    params?: string[];
    maxBytes?: number;
  };

  providers: Record<string, OidcProviderRegistration>;
  defaultProvider?: string;

  sessionStore: SessionStore;
  transactionStore: LoginTransactionStore;
  storageProtection: StorageProtectionConfig;

  resolveIdentity: ResolveIdentity;
  resolveAuthorization: ResolveAuthorization;

  auditWriter?: AuditWriter;
  timeouts?: {
    resolver?: Duration;
    providerFetch?: Duration;
  };
  limits?: {
    maxRoles?: number;
    maxScopes?: number;
  };
  deployment?: {
    assumeSameSite?: boolean;
  };
}

export interface LoginStartLimitConfig {
  /** Login starts allowed per client per window (default 60, 1–10000). */
  max?: number;
  /** Window duration (default `"1m"`, 1s–1h). */
  window?: Duration;
  /**
   * Client keys tracked at once (default 10000, 100–1000000). Live windows are never
   * evicted: once the table is full, new IPv6 /64s are charged to their /48 and
   * everything else to one shared overflow bucket.
   */
  maxTrackedClients?: number;
  /**
   * Login starts per window for the shared overflow bucket used while the client table
   * is full (default `10 × max`, at most 100000; range 1–100000).
   */
  overflowMax?: number;
  /**
   * Also limit loopback/private/shared/link-local client addresses (default `false`).
   * By default such an address is never limited, because it is usually a proxy or load
   * balancer that every user shares, even when it arrives as a forwarded hop. Set `true`
   * when `trustProxy` resolves to the real client and intranet clients should be limited.
   */
  limitPrivateClients?: boolean;
}

export interface OidcProviderRegistration {
  type: 'oidc';
  issuer: string;
  clientId: string;
  clientSecret: SecretSource;
  scopes: string[];
  integration?: OidcProviderIntegration;
  fetchUserInfo?: boolean;
  discoverable?: boolean;
  display?: { label: string };
  providerLogout?: { returnTo: string };
}

/** Normalized login-start limiter settings (`transactions.loginStartLimit`). */
export type LoginStartLimitSettings = {
  /** Login starts allowed per client key (and per aggregate prefix) per window. */
  max: number;
  windowMs: number;
  /** Upper bound on exact client keys tracked at once. */
  maxTrackedClients: number;
  /** Login starts allowed per window in the shared overflow bucket. */
  overflowMax: number;
  /** Limit loopback/private client addresses too (default false: never limited). */
  limitPrivateClients?: boolean;
};

export interface NormalizedAuthRuntimeConfig {
  applicationId: string;
  externalBaseUrl: URL;
  applicationBaseUrl: URL;
  basePath: string;
  defaultReturnPath: string;
  errorPath: string;
  environment: 'development' | 'production';

  session: {
    ttlMs: number;
    cookieName: string;
    maxSessionsPerUser: number;
    sameSite: CookieSameSite;
  };

  transactions: {
    ttlMs: number;
    maxOutstandingPerBrowser: number;
    /**
     * `null` when disabled with `loginStartLimit: false`. Always set by
     * `validateAuthRuntimeConfig`; optional so configs built by hand without it still
     * type-check (absent means the defaults).
     */
    loginStartLimit?: LoginStartLimitSettings | null;
  };

  loginContext?: {
    resolve: ResolveLoginContext;
    params: readonly string[];
    maxBytes: number;
  };

  providers: Record<string, NormalizedOidcProviderRegistration>;
  defaultProvider?: string;

  sessionStore: SessionStore;
  transactionStore: LoginTransactionStore;
  storageProtection: StorageProtectionConfig;

  resolveIdentity: ResolveIdentity;
  resolveAuthorization: ResolveAuthorization;

  auditWriter?: AuditWriter;
  resolverTimeoutMs: number;
  providerFetchTimeoutMs: number;
  maxRoles: number;
  maxScopes: number;
  deployment: {
    assumeSameSite: boolean;
  };
}

export interface NormalizedOidcProviderRegistration {
  type: 'oidc';
  issuer: string;
  clientId: string;
  clientSecret: SecretSource;
  scopes: string[];
  integration?: OidcProviderIntegration;
  fetchUserInfo: boolean;
  discoverable: boolean;
  display?: { label: string };
  providerLogout?: { returnTo: string };
}

export type { SecretSource, StorageProtectionConfig };
