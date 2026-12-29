import type {
  AuthAdapter,
  AuditWriter,
  HttpAuthenticationRuntime,
  RequestAuthenticator,
} from '@plumbus/core';
import { createCompositeRequestAuthenticator } from '@plumbus/core';
import type { FastifyInstance } from 'fastify';
import { assertSameSiteDeployment } from '../config/same-site.js';
import type { AuthRuntimeConfig, NormalizedAuthRuntimeConfig } from '../config/types.js';
import { validateAuthRuntimeConfig } from '../config/validate.js';
import { createStorageProtection } from '../crypto/protection.js';
import { createLoginFlow } from '../flow/login-flow.js';
import {
  clearDiscoveryRetries,
  createDiscoveryCache,
  discoverProvider,
  resolveClientSecret,
  type DiscoveredProvider,
} from '../providers/discovery.js';
import { createProviderAvailabilityMap } from '../providers/availability.js';
import { registerAuthRoutes } from '../routes/register.js';
import { createSessionAuthenticator, createSessionManager } from '../sessions/manager.js';
import { isMemoryLoginTransactionStore, isMemorySessionStore } from '../stores/memory.js';
import { createTransactionManager } from '../transactions/manager.js';
import { createAuthAuditEmitter } from './audit.js';
import type { AuthMetrics } from './metrics.js';
import { noopAuthMetrics } from './metrics.js';

export interface CreateAuthRuntimeOptions {
  bearer?: AuthAdapter;
  auditWriter?: AuditWriter;
  clock?: () => Date;
  metrics?: AuthMetrics;
}

/** Run one background expiry sweep; a store failure is logged and retried on the next sweep. */
export async function sweepExpired(label: string, sweep: () => Promise<number>): Promise<void> {
  try {
    await sweep();
  } catch (err) {
    console.warn(`[@plumbus/auth] expired ${label} sweep failed; retrying next sweep`, {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

const ANONYMOUS_SESSION_AUTHENTICATOR: RequestAuthenticator = {
  async authenticate() {
    return { status: 'anonymous' };
  },
};

export function createAuthRuntime(
  config: AuthRuntimeConfig,
  opts?: CreateAuthRuntimeOptions,
): HttpAuthenticationRuntime {
  const normalized = validateAuthRuntimeConfig(config);
  const availability = createProviderAvailabilityMap(Object.keys(normalized.providers));
  const discovered = new Map<string, DiscoveredProvider>();
  const discoveryRetries = new Map<string, ReturnType<typeof setTimeout>>();
  // Owned by this runtime: cached configurations embed this runtime's client credentials.
  const discoveryCache = createDiscoveryCache();
  let lifecycleAbort = new AbortController();
  const clientSecrets = new Map<string, string>();
  let protection: Awaited<ReturnType<typeof createStorageProtection>> | undefined;
  let sweepTimer: ReturnType<typeof setInterval> | undefined;
  const clock = opts?.clock ?? (() => new Date());
  const metrics = opts?.metrics ?? noopAuthMetrics;

  const audit = createAuthAuditEmitter({
    writer: opts?.auditWriter ?? config.auditWriter,
    onFailure: () => metrics.onAuditFailure?.(),
  });

  let sessions: ReturnType<typeof createSessionManager> | undefined;
  let loginFlow: ReturnType<typeof createLoginFlow> | undefined;
  let activeAuthenticator: RequestAuthenticator = createCompositeRequestAuthenticator({
    bearer: opts?.bearer,
    session: ANONYMOUS_SESSION_AUTHENTICATOR,
  });

  // Delegate to the live composite authenticator at request time. `createServer`
  // captures `authenticator` synchronously, before `initialize()` runs, so the
  // exposed authenticator forwards to `activeAuthenticator`, which is swapped once
  // `initialize()` creates the session manager without per-request allocations.
  const authenticator: RequestAuthenticator = {
    authenticate(request) {
      return activeAuthenticator.authenticate(request);
    },
  };

  return {
    authenticator,

    async initialize() {
      protection = await createStorageProtection(normalized.storageProtection, {
        applicationId: normalized.applicationId,
        environment: normalized.environment,
      });

      for (const [id, provider] of Object.entries(normalized.providers)) {
        const secret = await resolveClientSecret(provider.clientSecret);
        if (!secret) {
          throw new Error(`Provider "${id}" client secret is empty`);
        }
        clientSecrets.set(id, secret);
      }

      assertSameSiteDeployment(normalized.applicationBaseUrl, normalized.externalBaseUrl, {
        assumeSameSite: normalized.deployment.assumeSameSite,
      });

      sessions = createSessionManager({
        config: normalized,
        store: normalized.sessionStore,
        protection,
        clock,
        onSessionEvicted: (count) => {
          for (let i = 0; i < count; i++) {
            void audit.emit('auth.session.replaced', { reason: 'session_cap' });
            metrics.onSessionEvent?.('replaced');
          }
        },
      });
      activeAuthenticator = createCompositeRequestAuthenticator({
        bearer: opts?.bearer,
        session: createSessionAuthenticator(sessions, clock),
      });

      const transactions = createTransactionManager({
        config: normalized,
        store: normalized.transactionStore,
        protection,
      });

      loginFlow = createLoginFlow({
        config: normalized,
        transactions,
        sessions,
        getDiscovered: (providerId) => discovered.get(providerId),
        resolveClientSecret: async (providerId) => clientSecrets.get(providerId) ?? '',
        clock,
      });

      lifecycleAbort.abort();
      clearDiscoveryRetries(discoveryRetries);
      lifecycleAbort = new AbortController();

      await Promise.all(
        Object.entries(normalized.providers).map(async ([id, provider]) => {
          const start = Date.now();
          const result = await discoverProvider(id, provider, {
            cache: discoveryCache,
            environment: normalized.environment,
            fetchTimeoutMs: normalized.providerFetchTimeoutMs,
            clientSecret: clientSecrets.get(id) ?? '',
            availability,
            retryRegistry: discoveryRetries,
            signal: lifecycleAbort.signal,
            onDiscovered: (entry) => {
              discovered.set(id, entry);
            },
          });
          metrics.onDiscoveryProbe?.(id, Boolean(result), Date.now() - start);
          if (result) {
            discovered.set(id, result);
          }
        }),
      );

      if (
        normalized.environment === 'production' &&
        (isMemorySessionStore(normalized.sessionStore) ||
          isMemoryLoginTransactionStore(normalized.transactionStore))
      ) {
        console.warn(
          '[plumbus:auth] In-memory auth session/transaction stores are configured in production. ' +
            'Use PostgreSQL stores (createPostgresSessionStore / createPostgresLoginTransactionStore) ' +
            'for multi-instance persistence and bounded memory.',
        );
      }

      if (sweepTimer) {
        clearInterval(sweepTimer);
      }
      sweepTimer = setInterval(() => {
        const now = clock();
        void sweepExpired('sessions', async () => {
          try {
            return await normalized.sessionStore.deleteExpired(now);
          } finally {
            sessions?.pruneExpiredPrincipalCache?.(now.getTime());
          }
        });
        void sweepExpired('login transactions', () =>
          normalized.transactionStore.deleteExpired(now),
        );
      }, 60_000);
      sweepTimer.unref?.();
    },

    registerRoutes(app: FastifyInstance) {
      if (!sessions || !loginFlow) {
        throw new Error('Auth runtime not initialized');
      }
      registerAuthRoutes(app, {
        config: normalized,
        availability,
        getDiscovered: (providerId) => discovered.get(providerId),
        loginFlow,
        sessions,
        resolveClientSecret: async (providerId) => clientSecrets.get(providerId) ?? '',
        emitAudit: (event, metadata) => audit.emit(event, metadata),
        onLoginRateLimited: (providerId) => metrics.onLoginRateLimited?.(providerId),
        onLoginStartLimitWarning: (warning) => metrics.onLoginStartLimitWarning?.(warning),
        clock,
      });
    },

    async close() {
      if (sweepTimer) {
        clearInterval(sweepTimer);
        sweepTimer = undefined;
      }
      lifecycleAbort.abort();
      clearDiscoveryRetries(discoveryRetries);
    },

    describeHealth() {
      const providers = availability.snapshot();
      const allAvailable = Object.values(providers).every((state) => state === 'available');
      return {
        status: allAvailable ? 'ok' : 'degraded',
        providers,
      };
    },
  };
}

export type { NormalizedAuthRuntimeConfig };
