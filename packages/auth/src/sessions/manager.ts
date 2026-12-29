import type { AuthContext, AuthenticationResult, RequestAuthenticator } from '@plumbus/core';
import { executeResolveAuthorization } from '../resolvers/execute.js';
import type { SessionPrincipal } from '../resolvers/types.js';
import type { NormalizedAuthRuntimeConfig } from '../config/types.js';
import { isStaticStorageProtection, type StorageProtection } from '../crypto/protection.js';
import { randomToken } from '../crypto/random.js';
import type { SessionStore } from '../stores/types.js';
import {
  buildClearSessionCookieHeader,
  buildSessionCookieHeader,
  originMatchesApplication,
  parseOrigin,
  readSessionCookie,
  verifyCsrfToken,
} from './cookie.js';

interface SessionPrincipalPayload {
  userId: string;
  providerId: string;
  issuer: string;
  subject: string;
  csrfToken: string;
  acr?: string;
  amr?: readonly string[];
  providerAuthenticatedAt?: string;
}

export interface SessionManager {
  createSession(input: {
    userId: string;
    providerId: string;
    issuer: string;
    subject: string;
    acr?: string;
    amr?: readonly string[];
    providerAuthenticatedAt?: Date;
    now: Date;
  }): Promise<{ cookieValue: string; setCookie: string; sessionRef: string }>;
  authenticateSession(input: {
    cookies: Readonly<Record<string, string>>;
    method: string;
    origin?: string;
    csrfToken?: string;
    now: Date;
  }): Promise<AuthenticationResult>;
  /**
   * Single-query session authentication + metadata (`csrfToken`, `expiresAt`)
   * for `GET /auth/session`, avoiding redundant store reads and envelope decrypts.
   */
  inspectSession?(input: {
    cookies: Readonly<Record<string, string>>;
    method: string;
    origin?: string;
    csrfToken?: string;
    now: Date;
  }): Promise<{ result: AuthenticationResult; csrfToken?: string; expiresAt?: Date }>;
  deleteSession(cookieValue: string | undefined): Promise<void>;
  getCsrfForCookie(cookieValue: string | undefined, now: Date): Promise<string | null>;
  getSessionExpiry(cookieValue: string | undefined, now: Date): Promise<Date | null>;
  prepareLogout(input: {
    cookies: Readonly<Record<string, string>>;
    origin?: string;
    csrfToken?: string;
    now: Date;
  }): Promise<
    | { status: 'csrf_failed' }
    | { status: 'ok'; hadLiveSession: boolean; providerId?: string; cookieValue?: string }
  >;
  /**
   * Evict any cached decrypted principals whose session expiry is at or before `nowMs`.
   */
  pruneExpiredPrincipalCache?(nowMs: number): void;
}

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const PRINCIPAL_CACHE_MAX_ENTRIES = 4_096;

function isMutatingMethod(method: string): boolean {
  if (MUTATING_METHODS.has(method)) return true;
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return false;
  return MUTATING_METHODS.has(method.toUpperCase());
}

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) {
    return value;
  }
  Object.freeze(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      deepFreeze(value[i]);
    }
  } else {
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

interface CachedPrincipalEntry {
  payload: SessionPrincipalPayload;
  sessionIdHash: string;
  expiresAtMs: number;
}

export function createSessionManager(opts: {
  config: NormalizedAuthRuntimeConfig;
  store: SessionStore;
  protection: StorageProtection;
  clock?: () => Date;
  onSessionEvicted?: (count: number) => void;
}): SessionManager {
  const { config, store, protection } = opts;
  const clearHeader = buildClearSessionCookieHeader(config);
  const expectedOrigin = config.applicationBaseUrl.origin;

  // Bounded LRU cache of deeply-frozen decrypted session principals, scoped strictly to
  // this SessionManager instance (and enabled only when `protection` has a static frozen
  // keyring). Key rotation creates a new StorageProtection/SessionManager with an empty
  // cache, tampering with any byte of `principalEnvelope` or `sessionRef` misses the
  // cache and fails GCM verification, and deleted/expired/revoked sessions are evicted
  // from the cache. `resolveAuthorization` always executes fresh.
  const principalCache = isStaticStorageProtection(protection)
    ? new Map<string, CachedPrincipalEntry>()
    : null;
  const principalCacheKeyByIdHash = principalCache ? new Map<string, string>() : null;
  const principalCachePrefix = `${config.applicationId.length}:${config.applicationId}:`;
  let lastPrincipalCacheKey: string | undefined;

  function deletePrincipalCacheKey(cacheKey: string): void {
    if (!principalCache || !principalCacheKeyByIdHash) return;
    const existing = principalCache.get(cacheKey);
    if (!existing) return;
    principalCache.delete(cacheKey);
    if (principalCacheKeyByIdHash.get(existing.sessionIdHash) === cacheKey) {
      principalCacheKeyByIdHash.delete(existing.sessionIdHash);
    }
    if (lastPrincipalCacheKey === cacheKey) {
      lastPrincipalCacheKey = undefined;
    }
  }

  function evictPrincipalBySessionIdHash(sessionIdHash: string): void {
    if (!principalCacheKeyByIdHash) return;
    const cacheKey = principalCacheKeyByIdHash.get(sessionIdHash);
    if (cacheKey !== undefined) {
      deletePrincipalCacheKey(cacheKey);
    }
  }

  function pruneExpiredPrincipalCache(nowMs: number): void {
    if (!principalCache || !principalCacheKeyByIdHash) return;
    for (const [cacheKey, entry] of principalCache) {
      if (nowMs >= entry.expiresAtMs) {
        deletePrincipalCacheKey(cacheKey);
      }
    }
  }

  function matchesApplicationOrigin(originHeader: string | undefined): boolean {
    if (!originHeader) return false;
    if (expectedOrigin !== 'null' && originHeader === expectedOrigin) {
      return true;
    }
    const origin = parseOrigin(originHeader);
    return origin !== null && originMatchesApplication(origin, config.applicationBaseUrl);
  }

  function openPrincipalPayload(
    sessionIdHash: string,
    sessionRef: string,
    principalEnvelope: string,
    expiresAtMs: number,
    nowMs: number,
  ): SessionPrincipalPayload {
    if (!principalCache || !principalCacheKeyByIdHash || !isStaticStorageProtection(protection)) {
      return protection.openJson(
        'session-principal',
        1,
        sessionRef,
        principalEnvelope,
      ) as SessionPrincipalPayload;
    }
    const cacheKey = `${principalCachePrefix}${sessionRef.length}:${sessionRef}:${principalEnvelope}`;
    const cached = principalCache.get(cacheKey);
    if (cached !== undefined) {
      if (nowMs >= cached.expiresAtMs) {
        deletePrincipalCacheKey(cacheKey);
      } else {
        if (cacheKey !== lastPrincipalCacheKey) {
          principalCache.delete(cacheKey);
          principalCache.set(cacheKey, cached);
          lastPrincipalCacheKey = cacheKey;
        }
        return cached.payload;
      }
    }
    const opened = protection.openJson(
      'session-principal',
      1,
      sessionRef,
      principalEnvelope,
    ) as SessionPrincipalPayload;
    const frozen = deepFreeze(opened);
    evictPrincipalBySessionIdHash(sessionIdHash);
    if (nowMs < expiresAtMs) {
      if (principalCache.size >= PRINCIPAL_CACHE_MAX_ENTRIES) {
        const oldestKey = principalCache.keys().next().value;
        if (oldestKey !== undefined) {
          deletePrincipalCacheKey(oldestKey);
        }
      }
      principalCache.set(cacheKey, { payload: frozen, sessionIdHash, expiresAtMs });
      principalCacheKeyByIdHash.set(sessionIdHash, cacheKey);
      lastPrincipalCacheKey = cacheKey;
    }
    return frozen;
  }

  async function loadRecord(cookieValue: string) {
    const sessionIdHash = protection.hmac('session-id-hmac', cookieValue);
    const record = await store.getByIdHash({
      applicationId: config.applicationId,
      sessionIdHash,
    });
    if (!record) {
      evictPrincipalBySessionIdHash(sessionIdHash);
    }
    return record;
  }

  async function authenticateSessionWithDetails(input: {
    cookies: Readonly<Record<string, string>>;
    method: string;
    origin?: string;
    csrfToken?: string;
    now: Date;
  }): Promise<{ result: AuthenticationResult; csrfToken?: string; expiresAt?: Date }> {
    const cookieValue = readSessionCookie(input.cookies, config.session.cookieName);
    if (!cookieValue) {
      return { result: { status: 'anonymous' } };
    }

    const record = await loadRecord(cookieValue);
    if (!record) {
      return {
        result: { status: 'anonymous', clearSessionCookie: true, clearCookieHeader: clearHeader },
      };
    }
    if (input.now >= record.expiresAt) {
      evictPrincipalBySessionIdHash(record.sessionIdHash);
      try {
        await store.deleteByIdHash({
          applicationId: config.applicationId,
          sessionIdHash: record.sessionIdHash,
        });
      } finally {
        evictPrincipalBySessionIdHash(record.sessionIdHash);
      }
      return {
        result: { status: 'anonymous', clearSessionCookie: true, clearCookieHeader: clearHeader },
      };
    }

    // Check Origin + CSRF synchronously before invoking resolveAuthorization so
    // forged/missing-CSRF unsafe requests never trigger downstream auth DB calls.
    if (isMutatingMethod(input.method)) {
      if (!matchesApplicationOrigin(input.origin)) {
        return { result: { status: 'invalid', code: 'csrf_failed' } };
      }
      const csrfValid = verifyCsrfToken(
        (value) => protection.hmac('csrf-hmac', value),
        record.csrfHash,
        input.csrfToken,
      );
      if (!csrfValid) {
        return { result: { status: 'invalid', code: 'csrf_failed' } };
      }
    }

    let principalPayload: SessionPrincipalPayload;
    try {
      principalPayload = openPrincipalPayload(
        record.sessionIdHash,
        record.sessionRef,
        record.principalEnvelope,
        record.expiresAt.getTime(),
        input.now.getTime(),
      );
    } catch {
      return { result: { status: 'unavailable', code: 'authentication_unavailable' } };
    }

    const principal: SessionPrincipal = {
      userId: principalPayload.userId,
      providerId: principalPayload.providerId,
      issuer: principalPayload.issuer,
      subject: principalPayload.subject,
      sessionRef: record.sessionRef,
      authenticatedAt: new Date(record.createdAt.getTime()),
      acr: principalPayload.acr,
      amr: principalPayload.amr ? [...principalPayload.amr] : undefined,
    };

    const authResult = await executeResolveAuthorization(
      config.resolveAuthorization,
      principal,
      config.resolverTimeoutMs,
      { maxRoles: config.maxRoles, maxScopes: config.maxScopes },
    );

    if (authResult.status === 'temporary') {
      return { result: { status: 'unavailable', code: 'authentication_unavailable' } };
    }
    if (authResult.status === 'revoked') {
      evictPrincipalBySessionIdHash(record.sessionIdHash);
      try {
        await store.deleteByIdHash({
          applicationId: config.applicationId,
          sessionIdHash: record.sessionIdHash,
        });
      } finally {
        evictPrincipalBySessionIdHash(record.sessionIdHash);
      }
      return {
        result: { status: 'anonymous', clearSessionCookie: true, clearCookieHeader: clearHeader },
      };
    }

    const auth: AuthContext = {
      userId: principal.userId,
      roles: authResult.roles,
      scopes: authResult.scopes,
      tenantId: authResult.tenantId,
      provider: 'oidc',
      providerId: principal.providerId,
      sessionId: record.sessionRef,
      authenticatedAt: record.createdAt,
    };
    return {
      result: { status: 'authenticated', auth },
      csrfToken: principalPayload.csrfToken,
      expiresAt: record.expiresAt,
    };
  }

  return {
    async createSession(input) {
      const cookieValue = randomToken();
      const sessionRef = randomToken();
      const csrfToken = randomToken();
      const principal: SessionPrincipalPayload = {
        userId: input.userId,
        providerId: input.providerId,
        issuer: input.issuer,
        subject: input.subject,
        csrfToken,
        acr: input.acr,
        amr: input.amr,
        providerAuthenticatedAt: input.providerAuthenticatedAt?.toISOString(),
      };
      const principalEnvelope = protection.sealJson('session-principal', 1, sessionRef, principal);
      const record = {
        applicationId: config.applicationId,
        sessionRef,
        sessionIdHash: protection.hmac('session-id-hmac', cookieValue),
        userLookup: protection.hmac('user-lookup-hmac', input.userId),
        principalEnvelope,
        csrfHash: protection.hmac('csrf-hmac', csrfToken),
        schemaVersion: 1,
        createdAt: input.now,
        expiresAt: new Date(input.now.getTime() + config.session.ttlMs),
      };
      let evicted = 0;
      if (store.createWithSessionCap) {
        evicted = await store.createWithSessionCap(record, config.session.maxSessionsPerUser);
      } else {
        await store.create(record);
        evicted = await store.evictOldestForUser({
          applicationId: config.applicationId,
          userLookup: record.userLookup,
          keep: config.session.maxSessionsPerUser,
        });
      }
      if (evicted > 0) {
        opts.onSessionEvicted?.(evicted);
      }
      const maxAgeSeconds = Math.ceil(config.session.ttlMs / 1000);
      return {
        cookieValue,
        setCookie: buildSessionCookieHeader(config, cookieValue, maxAgeSeconds),
        sessionRef,
      };
    },

    async authenticateSession(input) {
      const { result } = await authenticateSessionWithDetails(input);
      return result;
    },

    inspectSession: authenticateSessionWithDetails,

    async deleteSession(cookieValue) {
      if (!cookieValue) return;
      const sessionIdHash = protection.hmac('session-id-hmac', cookieValue);
      evictPrincipalBySessionIdHash(sessionIdHash);
      try {
        await store.deleteByIdHash({
          applicationId: config.applicationId,
          sessionIdHash,
        });
      } finally {
        evictPrincipalBySessionIdHash(sessionIdHash);
      }
    },

    async getCsrfForCookie(cookieValue, now) {
      if (!cookieValue) return null;
      const record = await loadRecord(cookieValue);
      if (!record) return null;
      if (now >= record.expiresAt) {
        evictPrincipalBySessionIdHash(record.sessionIdHash);
        return null;
      }
      try {
        const principalPayload = openPrincipalPayload(
          record.sessionIdHash,
          record.sessionRef,
          record.principalEnvelope,
          record.expiresAt.getTime(),
          now.getTime(),
        );
        return principalPayload.csrfToken;
      } catch {
        return null;
      }
    },

    async getSessionExpiry(cookieValue, now) {
      if (!cookieValue) return null;
      const record = await loadRecord(cookieValue);
      if (!record) return null;
      if (now >= record.expiresAt) {
        evictPrincipalBySessionIdHash(record.sessionIdHash);
        return null;
      }
      return record.expiresAt;
    },

    async prepareLogout(input) {
      const cookieValue = readSessionCookie(input.cookies, config.session.cookieName);
      if (!cookieValue) {
        return { status: 'ok', hadLiveSession: false };
      }

      const record = await loadRecord(cookieValue);
      if (!record) {
        return { status: 'ok', hadLiveSession: false, cookieValue };
      }
      if (input.now >= record.expiresAt) {
        evictPrincipalBySessionIdHash(record.sessionIdHash);
        return { status: 'ok', hadLiveSession: false, cookieValue };
      }

      if (!matchesApplicationOrigin(input.origin)) {
        return { status: 'csrf_failed' };
      }
      const csrfValid = verifyCsrfToken(
        (value) => protection.hmac('csrf-hmac', value),
        record.csrfHash,
        input.csrfToken,
      );
      if (!csrfValid) {
        return { status: 'csrf_failed' };
      }

      let providerId: string | undefined;
      try {
        const principalPayload = openPrincipalPayload(
          record.sessionIdHash,
          record.sessionRef,
          record.principalEnvelope,
          record.expiresAt.getTime(),
          input.now.getTime(),
        );
        providerId = principalPayload.providerId;
      } catch {
        providerId = undefined;
      }

      return { status: 'ok', hadLiveSession: true, providerId, cookieValue };
    },

    pruneExpiredPrincipalCache,
  };
}

export function createSessionAuthenticator(
  sessionManager: SessionManager,
  clock?: () => Date,
): RequestAuthenticator {
  const nowFn = clock ?? (() => new Date());
  return {
    async authenticate(request) {
      return sessionManager.authenticateSession({
        cookies: request.cookies,
        method: request.method,
        origin: request.origin,
        csrfToken: request.csrfToken,
        now: nowFn(),
      });
    },
  };
}
