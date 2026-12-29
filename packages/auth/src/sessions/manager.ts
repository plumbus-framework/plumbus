import type { AuthContext, AuthenticationResult, RequestAuthenticator } from '@plumbus/core';
import { executeResolveAuthorization } from '../resolvers/execute.js';
import type { SessionPrincipal } from '../resolvers/types.js';
import type { NormalizedAuthRuntimeConfig } from '../config/types.js';
import type { StorageProtection } from '../crypto/protection.js';
import { randomToken } from '../crypto/random.js';
import type { ProtectedSessionRecord, SessionStore } from '../stores/types.js';
import {
  buildClearSessionCookieHeader,
  buildSessionCookieHeader,
  originMatchesApplication,
  parseOrigin,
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

interface SessionRequest {
  cookies: Readonly<Record<string, string>>;
  origin?: string;
  csrfToken?: string;
  now: Date;
}

interface SessionInspection {
  result: AuthenticationResult;
  csrfToken?: string;
  expiresAt?: Date;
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
  }): Promise<{ setCookie: string }>;
  /**
   * Single-query session authentication + metadata (`csrfToken`, `expiresAt`)
   * for `GET /auth/session`, avoiding redundant store reads and envelope decrypts.
   */
  inspectSession(input: SessionRequest & { method: string }): Promise<SessionInspection>;
  deleteSession(cookieValue: string | undefined): Promise<void>;
  prepareLogout(
    input: SessionRequest,
  ): Promise<
    | { status: 'csrf_failed' }
    | { status: 'ok'; hadLiveSession: boolean; providerId?: string; cookieValue?: string }
  >;
}

export function createSessionManager(opts: {
  config: NormalizedAuthRuntimeConfig;
  store: SessionStore;
  protection: StorageProtection;
  onSessionEvicted?: (count: number) => void;
}): SessionManager {
  const { config, store, protection } = opts;

  async function loadRecord(cookieValue: string) {
    return store.getByIdHash({
      applicationId: config.applicationId,
      sessionIdHash: protection.hmac('session-id-hmac', cookieValue),
    });
  }

  function validCsrf(input: SessionRequest, csrfHash: string): boolean {
    const origin = parseOrigin(input.origin);
    if (!origin || !originMatchesApplication(origin, config.applicationBaseUrl)) return false;
    return verifyCsrfToken(
      (value) => protection.hmac('csrf-hmac', value),
      csrfHash,
      input.csrfToken,
    );
  }

  function openPrincipal(record: ProtectedSessionRecord): SessionPrincipalPayload {
    return protection.openJson(
      'session-principal',
      1,
      record.sessionRef,
      record.principalEnvelope,
    ) as SessionPrincipalPayload;
  }

  return {
    async inspectSession(input) {
      const cookieValue = input.cookies[config.session.cookieName];
      if (!cookieValue) {
        return { result: { status: 'anonymous' } };
      }

      const clearHeader = buildClearSessionCookieHeader(config);
      const record = await loadRecord(cookieValue);
      if (!record) {
        return {
          result: { status: 'anonymous', clearSessionCookie: true, clearCookieHeader: clearHeader },
        };
      }
      if (input.now >= record.expiresAt) {
        await store.deleteByIdHash({
          applicationId: config.applicationId,
          sessionIdHash: record.sessionIdHash,
        });
        return {
          result: { status: 'anonymous', clearSessionCookie: true, clearCookieHeader: clearHeader },
        };
      }

      // Check Origin + CSRF synchronously before invoking resolveAuthorization so
      // forged/missing-CSRF unsafe requests never trigger downstream auth DB calls.
      const unsafe = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(input.method.toUpperCase());
      if (unsafe && !validCsrf(input, record.csrfHash)) {
        return { result: { status: 'invalid', code: 'csrf_failed' } };
      }

      let principalPayload: SessionPrincipalPayload;
      try {
        principalPayload = openPrincipal(record);
      } catch {
        return { result: { status: 'unavailable', code: 'authentication_unavailable' } };
      }

      const principal: SessionPrincipal = {
        userId: principalPayload.userId,
        providerId: principalPayload.providerId,
        issuer: principalPayload.issuer,
        subject: principalPayload.subject,
        sessionRef: record.sessionRef,
        authenticatedAt: record.createdAt,
        acr: principalPayload.acr,
        amr: principalPayload.amr,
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
        await store.deleteByIdHash({
          applicationId: config.applicationId,
          sessionIdHash: record.sessionIdHash,
        });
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
    },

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
      return { setCookie: buildSessionCookieHeader(config, cookieValue, maxAgeSeconds) };
    },

    async deleteSession(cookieValue) {
      if (!cookieValue) return;
      await store.deleteByIdHash({
        applicationId: config.applicationId,
        sessionIdHash: protection.hmac('session-id-hmac', cookieValue),
      });
    },

    async prepareLogout(input) {
      const cookieValue = input.cookies[config.session.cookieName];
      if (!cookieValue) {
        return { status: 'ok', hadLiveSession: false };
      }

      const record = await loadRecord(cookieValue);
      if (!record || input.now >= record.expiresAt) {
        return { status: 'ok', hadLiveSession: false, cookieValue };
      }

      if (!validCsrf(input, record.csrfHash)) {
        return { status: 'csrf_failed' };
      }

      let providerId: string | undefined;
      try {
        providerId = openPrincipal(record).providerId;
      } catch {
        providerId = undefined;
      }

      return { status: 'ok', hadLiveSession: true, providerId, cookieValue };
    },
  };
}

export function createSessionAuthenticator(
  sessionManager: SessionManager,
  clock?: () => Date,
): RequestAuthenticator {
  const nowFn = clock ?? (() => new Date());
  return {
    async authenticate(request) {
      const { result } = await sessionManager.inspectSession({
        cookies: request.cookies,
        method: request.method,
        origin: request.origin,
        csrfToken: request.csrfToken,
        now: nowFn(),
      });
      return result;
    },
  };
}
