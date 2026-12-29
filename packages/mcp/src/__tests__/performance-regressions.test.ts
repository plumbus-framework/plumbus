import http from 'node:http';
import net from 'node:net';
import {
  type AuthContext,
  type CapabilityContract,
  CapabilityRegistry,
  type ContextDependencies,
  createInMemoryIdempotencyStore,
  defineCapability,
  IdempotencyConfigError,
  type IdempotencyStore,
  McpToolNameConflictError,
} from '@plumbus/core';
import { createTestContext } from '@plumbus/core/testing';
import { z } from '@plumbus/core/zod';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ensureIdempotentToolsValid,
  ensureUniqueMcpToolNames,
  getCachedToolDefinitions,
  getMcpRegistrySnapshot,
  resolveMcpToolCapabilityCached,
} from '../registry-cache.js';
import { createMcpServer } from '../server.js';
import {
  type McpEvictionCandidate,
  registerMcpOnFastify,
  selectEvictionVictim,
} from '../transports/http.js';
import { missingScopeRequirement, resolveMcpOAuth } from '../transports/oauth.js';
import type { McpServerConfig } from '../types.js';

const effects = { data: [], events: [], external: [], ai: false };

function makeCap(
  name: string,
  options: {
    domain?: string;
    alias?: string;
    scopes?: string[];
    idempotency?: { mode: 'optional' | 'required'; commit?: 'transactional' };
    collidingIdempotencyKey?: boolean;
  } = {},
): CapabilityContract {
  return defineCapability({
    name,
    domain: options.domain ?? 'perf',
    description: `Capability ${name}`,
    kind: options.idempotency ? 'action' : 'query',
    exposeAs: ['mcp'],
    ...(options.alias ? { mcp: { name: options.alias } } : {}),
    access: options.scopes ? { scopes: options.scopes, tenantScoped: false } : { public: true },
    ...(options.idempotency ? { idempotency: options.idempotency } : {}),
    input: options.collidingIdempotencyKey
      ? z.object({ idempotencyKey: z.string() })
      : z.object({ value: z.string().optional() }),
    output: z.object({ ok: z.boolean(), name: z.string() }),
    effects,
    handler: async () => ({ ok: true, name }),
  }) as unknown as CapabilityContract;
}

/** Reference O(S * P) eviction oracle matching the pre-optimization algorithm verbatim. */
function referenceSelectEvictionVictim(
  sessions: ReadonlyMap<string, McpEvictionCandidate>,
  pending: ReadonlyMap<string, number>,
  requesterFairKey: string,
  maxSessionsPerPrincipal: number,
  evictionMinIdleMs: number,
  now: number,
): string | undefined {
  const isEvictable = (s: McpEvictionCandidate) =>
    s.inFlight === 0 && now - s.lastActiveAt >= evictionMinIdleMs;
  const findIdle = (fairKey?: string): string | undefined => {
    for (const [id, s] of sessions) {
      if (fairKey !== undefined && s.fairKey !== fairKey) continue;
      if (isEvictable(s)) return id;
    }
    return undefined;
  };
  const counts = new Map<string, number>();
  for (const s of sessions.values()) counts.set(s.fairKey, (counts.get(s.fairKey) ?? 0) + 1);
  for (const [k, n] of pending) counts.set(k, (counts.get(k) ?? 0) + n);
  const mine = counts.get(requesterFairKey) ?? 0;
  if (mine >= maxSessionsPerPrincipal) return findIdle(requesterFairKey);
  const heavier = [...counts]
    .filter(([k, n]) => k !== requesterFairKey && n > mine + 1)
    .sort((a, b) => b[1] - a[1]);
  for (const [k] of heavier) {
    const id = findIdle(k);
    if (id !== undefined) return id;
  }
  return findIdle(undefined);
}

describe('single-pass session eviction (selectEvictionVictim)', () => {
  it('matches the reference algorithm across randomized session pools, ties, pending counts, and idle thresholds', () => {
    // Deterministic PRNG (mulberry32) so failures are 100% reproducible.
    let seed = 0x5eed1234;
    const nextRand = () => {
      seed |= 0;
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };

    const now = 100_000;
    for (let trial = 0; trial < 200; trial++) {
      const principalCount = 2 + Math.floor(nextRand() * 12);
      const sessionCount = Math.floor(nextRand() * 40);
      const sessions = new Map<string, McpEvictionCandidate>();
      for (let i = 0; i < sessionCount; i++) {
        const p = `p-${Math.floor(nextRand() * principalCount)}`;
        sessions.set(`s-${i}`, {
          fairKey: p,
          inFlight: nextRand() < 0.55 ? 1 : 0,
          lastActiveAt: now - Math.floor(nextRand() * 1000),
        });
      }
      const pending = new Map<string, number>();
      const pendingEntries = Math.floor(nextRand() * 5);
      for (let i = 0; i < pendingEntries; i++) {
        const p = `p-${Math.floor(nextRand() * (principalCount + 2))}`;
        pending.set(p, (pending.get(p) ?? 0) + 1 + Math.floor(nextRand() * 3));
      }
      const requester = `p-${Math.floor(nextRand() * (principalCount + 2))}`;
      const maxPerPrincipal = 1 + Math.floor(nextRand() * 6);
      const minIdleMs = nextRand() < 0.5 ? 0 : Math.floor(nextRand() * 600);

      const expected = referenceSelectEvictionVictim(
        sessions,
        pending,
        requester,
        maxPerPrincipal,
        minIdleMs,
        now,
      );
      const actual = selectEvictionVictim(
        sessions,
        pending,
        requester,
        maxPerPrincipal,
        minIdleMs,
        now,
      );
      expect(actual).toBe(expected);
    }
  });

  it('skips heavier principals whose sessions are all in-flight and falls back to the LRU idle session', () => {
    const now = 10_000;
    const sessions = new Map<string, McpEvictionCandidate>();
    for (let i = 0; i < 4999; i++) {
      sessions.set(`busy-${i}`, {
        fairKey: `heavy-${i % 999}`,
        inFlight: 1,
        lastActiveAt: now - 5000,
      });
    }
    sessions.set('sole-idle', { fairKey: 'light-user', inFlight: 0, lastActiveAt: now - 100 });

    const victim = selectEvictionVictim(sessions, new Map(), 'newcomer', 32, 0, now);
    expect(victim).toBe('sole-idle');
  });

  it('preserves exact counts-insertion-order tie breaking among equal-count heavier principals', () => {
    const now = 10_000;
    // Principal A appears first in sessions (even though its first session is busy),
    // principal B appears second with the same total count (2). A's idle session wins.
    const sessions = new Map<string, McpEvictionCandidate>([
      ['a-busy', { fairKey: 'A', inFlight: 1, lastActiveAt: now }],
      ['b-idle-1', { fairKey: 'B', inFlight: 0, lastActiveAt: now }],
      ['b-idle-2', { fairKey: 'B', inFlight: 0, lastActiveAt: now }],
      ['a-idle', { fairKey: 'A', inFlight: 0, lastActiveAt: now }],
    ]);
    const victim = selectEvictionVictim(sessions, new Map(), 'C', 32, 0, now);
    expect(victim).toBe('a-idle');
  });

  it('returns undefined when all sessions are busy or within evictionMinIdleMs', () => {
    const now = 10_000;
    const busy = new Map<string, McpEvictionCandidate>([
      ['s1', { fairKey: 'A', inFlight: 1, lastActiveAt: now - 5000 }],
      ['s2', { fairKey: 'B', inFlight: 2, lastActiveAt: now - 5000 }],
    ]);
    expect(selectEvictionVictim(busy, new Map(), 'C', 32, 0, now)).toBeUndefined();

    const tooRecent = new Map<string, McpEvictionCandidate>([
      ['s1', { fairKey: 'A', inFlight: 0, lastActiveAt: now - 50 }],
    ]);
    expect(selectEvictionVictim(tooRecent, new Map(), 'C', 32, 500, now)).toBeUndefined();
  });
});

describe('concurrent OAuth missingScopeRequirement', () => {
  const auth: AuthContext = {
    userId: 'u1',
    tenantId: 't1',
    roles: ['user'],
    scopes: [],
    provider: 'jwt',
  };
  const authAdapter = {
    verifiesAudience: 'https://mcp.example.com/mcp',
    authenticate: async () => auth,
  };
  const oauth = resolveMcpOAuth(
    {
      resource: 'https://mcp.example.com/mcp',
      authorizationServers: ['https://auth.example.com'],
      requiredScopes: ['mcp:base'],
    },
    authAdapter,
    '/mcp',
  );

  it('evaluates distinct batch tools concurrently while preserving deterministic scope order', async () => {
    const registry = new CapabilityRegistry();
    for (let i = 0; i < 20; i++) {
      registry.register(makeCap(`tool_${i}`, { alias: `alias_${i}`, scopes: [`s:${i}`] }));
    }

    // Reverse delays: earlier tools resolve slower so any non-deterministic push order would scramble scopes.
    let inFlight = 0;
    let peakConcurrency = 0;
    const config = {
      registry,
      isToolAvailable: async (cap: CapabilityContract) => {
        const idx = Number(cap.name.split('_')[1]);
        inFlight++;
        peakConcurrency = Math.max(peakConcurrency, inFlight);
        await new Promise((r) => setTimeout(r, (20 - idx) * 2));
        inFlight--;
        return true;
      },
    };

    const batch = Array.from({ length: 20 }, (_, i) => ({
      jsonrpc: '2.0',
      id: i,
      method: 'tools/call',
      params: { name: `alias_${i}`, arguments: {} },
    }));

    const missing = await missingScopeRequirement(oauth, config, batch, auth);
    expect(peakConcurrency).toBe(20);
    expect(missing).toEqual(['mcp:base', ...Array.from({ length: 20 }, (_, i) => `s:${i}`)]);
  });

  it('handles partial rejected and throwing isToolAvailable hooks in a batch without failing healthy tools', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const registry = new CapabilityRegistry();
      registry.registerAll([
        makeCap('ok1', { alias: 'a_ok1', scopes: ['s:ok1'] }),
        makeCap('rejects', { alias: 'a_rejects', scopes: ['s:rejects'] }),
        makeCap('hidden', { alias: 'a_hidden', scopes: ['s:hidden'] }),
        makeCap('throws', { alias: 'a_throws', scopes: ['s:throws'] }),
        makeCap('ok2', { alias: 'a_ok2', scopes: ['s:ok2'] }),
      ]);

      const config = {
        registry,
        isToolAvailable: async (cap: CapabilityContract) => {
          if (cap.name === 'throws') throw new Error('sync-like failure');
          await new Promise((r) => setTimeout(r, 10));
          if (cap.name === 'rejects') return Promise.reject(new Error('network timeout'));
          if (cap.name === 'hidden') return false;
          return true;
        },
      };

      const batch = ['a_ok1', 'a_rejects', 'a_hidden', 'a_throws', 'a_ok2', 'perf.ok1'].map(
        (name, id) => ({
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: { name, arguments: {} },
        }),
      );

      const missing = await missingScopeRequirement(oauth, config, batch, auth);
      expect(missing).toEqual(['mcp:base', 's:ok1', 's:ok2']);
      expect(errorSpy).toHaveBeenCalledTimes(2);
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe('registry snapshot cache & dynamic invalidation', () => {
  const shared = createTestContext();
  function makeConfig(
    registry: CapabilityRegistry,
    extra: Partial<McpServerConfig> = {},
  ): McpServerConfig {
    return {
      registry,
      db: {} as McpServerConfig['db'],
      authAdapter: {
        authenticate: async () => ({
          userId: 'u1',
          tenantId: 't1',
          roles: ['user'],
          scopes: [],
          provider: 'test',
        }),
      },
      createDependencies: (auth): ContextDependencies => ({
        auth,
        data: shared.data,
        events: shared.events,
        flows: shared.flows,
        audit: shared.audit,
        logger: shared.logger,
        time: shared.time,
        config: shared.config,
        translations: shared.translations,
        ai: shared.ai,
      }),
      ...extra,
    };
  }

  it('reuses the snapshot across repeated lookups and invalidates immediately when a capability is added', () => {
    const registry = new CapabilityRegistry();
    const first = makeCap('alpha', { alias: 'alpha_alias', idempotency: { mode: 'optional' } });
    registry.register(first);

    const snap1 = getMcpRegistrySnapshot(registry);
    ensureUniqueMcpToolNames(snap1);
    ensureIdempotentToolsValid(snap1, undefined);
    const defs1 = getCachedToolDefinitions(snap1, false);

    // Cache hit returns identical snapshot & tool definitions without recomputing.
    const snap2 = getMcpRegistrySnapshot(registry);
    expect(snap2).toBe(snap1);
    expect(getCachedToolDefinitions(snap2, false)).toBe(defs1);
    expect(resolveMcpToolCapabilityCached(registry, 'alpha_alias')).toBe(first);
    expect(resolveMcpToolCapabilityCached(registry, 'perf.alpha')).toBe(first);

    // Dynamically adding a capability invalidates the snapshot cleanly.
    const second = makeCap('beta', { alias: 'beta_alias' });
    registry.register(second);

    const snap3 = getMcpRegistrySnapshot(registry);
    expect(snap3).not.toBe(snap1);
    expect(snap3.eligibleCaps).toHaveLength(2);
    expect(resolveMcpToolCapabilityCached(registry, 'beta_alias')).toBe(second);
    expect(resolveMcpToolCapabilityCached(registry, 'perf.beta')).toBe(second);
    expect(getCachedToolDefinitions(snap3, false).map((t) => t.name)).toEqual([
      'alpha_alias',
      'beta_alias',
    ]);
  });

  it('re-runs unique tool name and idempotency validation after dynamic capability registration', () => {
    const regConflict = new CapabilityRegistry();
    regConflict.register(makeCap('one', { alias: 'shared_alias' }));
    createMcpServer(makeConfig(regConflict));
    regConflict.register(makeCap('two', { alias: 'shared_alias' }));
    expect(() => createMcpServer(makeConfig(regConflict))).toThrow(McpToolNameConflictError);

    const regIdem = new CapabilityRegistry();
    regIdem.register(makeCap('ok', { idempotency: { mode: 'optional' } }));
    createMcpServer(makeConfig(regIdem));
    regIdem.register(
      makeCap('bad', { idempotency: { mode: 'optional' }, collidingIdempotencyKey: true }),
    );
    expect(() => createMcpServer(makeConfig(regIdem))).toThrow(IdempotencyConfigError);
  });

  it('validates each new idempotencyStore independently against transactional tools', () => {
    const registry = new CapabilityRegistry();
    registry.register(
      makeCap('charge', { idempotency: { mode: 'required', commit: 'transactional' } }),
    );
    const durable: IdempotencyStore = {
      claim: async () => ({ status: 'new' }),
      complete: async () => {},
      abort: async () => {},
      completeInTransaction: async () => true,
    };
    const config = makeConfig(registry, { idempotencyStore: durable });
    expect(() => createMcpServer(config)).not.toThrow();

    // Switching live config to an in-memory store must still be rejected.
    config.idempotencyStore = createInMemoryIdempotencyStore();
    expect(() => createMcpServer(config)).toThrow(IdempotencyConfigError);
  });

  it('falls back to comparing getAll() for custom/subclassed registries', () => {
    class CustomRegistry extends CapabilityRegistry {
      private readonly extra: CapabilityContract[] = [];
      addExtra(cap: CapabilityContract): void {
        this.extra.push(cap);
      }
      override getAll(): CapabilityContract[] {
        return [...super.getAll(), ...this.extra];
      }
    }

    const custom = new CustomRegistry();
    const c1 = makeCap('c1', { alias: 'custom_1' });
    custom.register(c1);
    const s1 = getMcpRegistrySnapshot(custom);
    expect(getMcpRegistrySnapshot(custom)).toBe(s1);
    expect(resolveMcpToolCapabilityCached(custom, 'custom_1')).toBe(c1);

    const c2 = makeCap('c2', { alias: 'custom_2' });
    custom.addExtra(c2);
    const s2 = getMcpRegistrySnapshot(custom);
    expect(s2).not.toBe(s1);
    expect(resolveMcpToolCapabilityCached(custom, 'custom_2')).toBe(c2);
  });
});

describe('dropped HTTP/SSE connections during session churn', () => {
  const apps: FastifyInstance[] = [];
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((a) => a.close()));
  });

  it('does not leak pending reservations or inFlight counts when clients drop sockets mid-handshake or mid-stream', async () => {
    const registry = new CapabilityRegistry();
    registry.register(makeCap('ping'));
    const shared = createTestContext();
    const app = Fastify({ logger: false });
    apps.push(app);

    await registerMcpOnFastify(
      app,
      {
        registry,
        db: {} as McpServerConfig['db'],
        server: {
          name: 'drop-test',
          instructions: async () => {
            await new Promise((r) => setTimeout(r, 30));
            return 'hi';
          },
        },
        authAdapter: {
          authenticate: async (h) => ({
            userId: h?.replace('Bearer ', '') ?? 'u0',
            tenantId: 't1',
            roles: ['user'],
            scopes: [],
            provider: 'test',
          }),
        },
        createDependencies: (auth): ContextDependencies => ({
          auth,
          data: shared.data,
          events: shared.events,
          flows: shared.flows,
          audit: shared.audit,
          logger: shared.logger,
          time: shared.time,
          config: shared.config,
          translations: shared.translations,
          ai: shared.ai,
        }),
      },
      { stateless: false, maxSessions: 3, maxSessionsPerPrincipal: 3 },
    );

    await app.listen({ host: '127.0.0.1', port: 0 });
    const addr = app.server.address();
    if (!addr || typeof addr === 'string') throw new Error('no address');
    const port = addr.port;
    const initBody = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'drop', version: '1.0' },
      },
    });

    // Drop 10 sockets mid-initialize while async server.instructions is still pending.
    await Promise.all(
      Array.from(
        { length: 10 },
        (_, i) =>
          new Promise<void>((resolve) => {
            const socket = net.connect(port, '127.0.0.1', () => {
              socket.write(
                `POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer drop-${i}\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nContent-Length: ${Buffer.byteLength(initBody)}\r\n\r\n${initBody}`,
              );
              setTimeout(() => {
                socket.destroy();
                resolve();
              }, 10);
            });
            socket.on('error', () => resolve());
          }),
      ),
    );
    await new Promise((r) => setTimeout(r, 80));

    // All 3 capacity slots must still be available (no leaked pendingTotal).
    const sessions: Array<{ auth: string; sid: string }> = [];
    for (let i = 0; i < 3; i++) {
      const auth = `Bearer ok-${i}`;
      const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: auth,
        },
        body: initBody,
      });
      expect(res.status).toBe(200);
      sessions.push({ auth, sid: res.headers.get('mcp-session-id') ?? '' });
      await res.text();
    }

    // Open SSE streams on all 3 sessions, then abruptly destroy them.
    const streams = await Promise.all(
      sessions.map(
        ({ auth, sid }) =>
          new Promise<{ req: http.ClientRequest; res: http.IncomingMessage }>((resolve, reject) => {
            const req = http.request(
              {
                host: '127.0.0.1',
                port,
                path: '/mcp',
                method: 'GET',
                agent: false,
                headers: {
                  accept: 'text/event-stream',
                  authorization: auth,
                  'mcp-session-id': sid,
                  'mcp-protocol-version': '2025-03-26',
                },
              },
              (res) => {
                res.resume();
                resolve({ req, res });
              },
            );
            req.on('error', reject);
            req.end();
          }),
      ),
    );
    for (const s of streams) {
      s.req.destroy();
      s.res.destroy();
    }
    await new Promise((r) => setTimeout(r, 50));

    // All 3 sessions must have inFlight === 0 and be cleanly evictable.
    for (let i = 0; i < 3; i++) {
      const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer newcomer-${i}`,
        },
        body: initBody,
      });
      expect(res.status).toBe(200);
      await res.text();
    }
  });
});
