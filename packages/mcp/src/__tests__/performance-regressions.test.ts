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
import { buildMcpToolDefinition } from '@plumbus/core/mcp';
import { createTestContext } from '@plumbus/core/testing';
import { z } from '@plumbus/core/zod';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cloneToolDefinition,
  ensureIdempotentToolsValid,
  ensureUniqueMcpToolNames,
  getCachedToolDefinition,
  getMcpRegistrySnapshot,
  resolveMcpToolCapabilityCached,
} from '../registry-cache.js';
import { createMcpServer } from '../server.js';
import { buildManifestFor, getCachedFullManifest } from '../tool-visibility.js';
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
    roles?: string[];
    scopes?: string[];
    idempotency?: { mode: 'optional' | 'required'; commit?: 'transactional' };
    collidingIdempotencyKey?: boolean;
    input?: z.ZodTypeAny;
  } = {},
): CapabilityContract {
  const access =
    options.roles || options.scopes
      ? {
          ...(options.roles ? { roles: options.roles } : {}),
          ...(options.scopes ? { scopes: options.scopes } : {}),
          tenantScoped: false,
        }
      : { public: true };
  return defineCapability({
    name,
    domain: options.domain ?? 'perf',
    description: `Capability ${name}`,
    kind: options.idempotency ? 'action' : 'query',
    exposeAs: ['mcp'],
    ...(options.alias ? { mcp: { name: options.alias } } : {}),
    access,
    ...(options.idempotency ? { idempotency: options.idempotency } : {}),
    input:
      options.input ??
      (options.collidingIdempotencyKey
        ? z.object({ idempotencyKey: z.string() })
        : z.object({ value: z.string().optional() })),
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

/** Open a stateful SSE stream on `/mcp` and assert a successful `200 text/event-stream` response. */
function openSseStream(
  port: number,
  auth: string,
  sid: string,
): Promise<{ req: http.ClientRequest; res: http.IncomingMessage }> {
  return new Promise((resolve, reject) => {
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
  });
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

describe('registry snapshot cache, security isolation & dynamic invalidation', () => {
  const shared = createTestContext();
  const apps: FastifyInstance[] = [];
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((a) => a.close()));
  });

  const userAuth: AuthContext = {
    userId: 'u-user',
    tenantId: 't1',
    roles: ['user'],
    scopes: [],
    provider: 'test',
  };
  const adminAuth: AuthContext = {
    userId: 'u-admin',
    tenantId: 't1',
    roles: ['admin', 'user'],
    scopes: [],
    provider: 'test',
  };

  function makeConfig(
    registry: CapabilityRegistry,
    extra: Partial<McpServerConfig> = {},
  ): McpServerConfig {
    return {
      registry,
      db: {} as McpServerConfig['db'],
      authAdapter: {
        authenticate: async (header) => {
          if (header === 'Bearer admin') return adminAuth;
          if (header === 'Bearer user') return userAuth;
          return userAuth;
        },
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

  it('reuses the snapshot across repeated lookups, clones cached definitions, and invalidates when a capability is added', () => {
    const registry = new CapabilityRegistry();
    const first = makeCap('alpha', { alias: 'alpha_alias', idempotency: { mode: 'optional' } });
    registry.register(first);

    const snap1 = getMcpRegistrySnapshot(registry);
    expect(snap1).toBeDefined();
    if (!snap1) throw new Error('expected snapshot');
    ensureUniqueMcpToolNames(snap1);
    ensureIdempotentToolsValid(snap1, undefined);
    const def1 = getCachedToolDefinition(snap1, first, false);

    // Cache hit returns identical snapshot, and each tool definition call returns an isolated clone.
    const snap2 = getMcpRegistrySnapshot(registry);
    expect(snap2).toBe(snap1);
    const def2 = getCachedToolDefinition(snap2, first, false);
    expect(def2).toEqual(def1);
    expect(def2).not.toBe(def1);
    expect(def2.inputSchema).not.toBe(def1.inputSchema);
    expect(resolveMcpToolCapabilityCached(registry, 'alpha_alias')).toBe(first);
    expect(resolveMcpToolCapabilityCached(registry, 'perf.alpha')).toBe(first);

    // Dynamically adding a capability invalidates the snapshot cleanly.
    const second = makeCap('beta', { alias: 'beta_alias' });
    registry.register(second);

    const snap3 = getMcpRegistrySnapshot(registry);
    expect(snap3).toBeDefined();
    if (!snap3) throw new Error('expected snapshot');
    expect(snap3).not.toBe(snap1);
    expect(snap3.eligibleCaps).toHaveLength(2);
    expect(resolveMcpToolCapabilityCached(registry, 'beta_alias')).toBe(second);
    expect(resolveMcpToolCapabilityCached(registry, 'perf.beta')).toBe(second);
    expect(getCachedFullManifest(registry, false).tools.map((t) => t.name)).toEqual([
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

  it('rechecks transactional idempotency store compatibility live even when the same store object loses completeInTransaction', () => {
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

    // Mutating the SAME store object to remove completeInTransaction must fail the next server creation.
    delete (durable as Partial<IdempotencyStore>).completeInTransaction;
    expect(() => createMcpServer(config)).toThrow(IdempotencyConfigError);

    // Switching live config to an in-memory store must also be rejected.
    config.idempotencyStore = createInMemoryIdempotencyStore();
    expect(() => createMcpServer(config)).toThrow(IdempotencyConfigError);
  });

  it('does not convert schemas of inaccessible tools during discovery (prevents HTTP 500 & private field disclosure)', async () => {
    const registry = new CapabilityRegistry();
    const publicPing = makeCap('ping');
    // z.record(...) emits additionalProperties !== false, which fails MCP input schema conversion
    // with an error naming the private property `secretAdminMap`.
    const adminBroken = makeCap('adminBroken', {
      roles: ['admin'],
      input: z.object({ secretAdminMap: z.record(z.string()) }),
    });
    const unavailableBroken = makeCap('unavailableBroken', {
      input: z.object({ hiddenHookMap: z.record(z.string()) }),
    });
    registry.registerAll([publicPing, adminBroken, unavailableBroken]);

    const app = Fastify({ logger: false });
    apps.push(app);
    const config = makeConfig(registry, {
      isToolAvailable: (cap) => cap.name !== 'unavailableBroken',
    });
    await registerMcpOnFastify(app, config, { stateless: true });

    // Non-admin HTTP discovery succeeds and only returns permitted, available tools.
    const discRes = await app.inject({
      method: 'GET',
      url: '/mcp/discovery',
      headers: { authorization: 'Bearer user' },
    });
    expect(discRes.statusCode).toBe(200);
    const discBody = discRes.json() as { manifest: { tools: Array<{ name: string }> } };
    expect(discBody.manifest.tools.map((t) => t.name)).toEqual(['perf.ping']);

    // Non-admin tools/list also succeeds without touching adminBroken or unavailableBroken schemas.
    const listRes = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: 'Bearer user',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
    });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.body).toContain('perf.ping');
    expect(listRes.body).not.toContain('secretAdminMap');
    expect(listRes.body).not.toContain('hiddenHookMap');

    // Sanity check: adminBroken genuinely triggers a schema conversion error when accessible.
    await expect(buildManifestFor(config, adminAuth)).rejects.toThrow(/secretAdminMap/);
  });

  it('isolates cached discovery definitions across principals even when a preSerialization hook mutates one response', async () => {
    const registry = new CapabilityRegistry();
    registry.registerAll([makeCap('shared'), makeCap('adminOnly', { roles: ['admin'] })]);

    const app = Fastify({ logger: false });
    apps.push(app);

    app.addHook('preSerialization', async (request, _reply, payload) => {
      if (request.headers.authorization === 'Bearer admin') {
        const body = payload as {
          manifest?: {
            tools?: Array<{
              description: string;
              inputSchema: Record<string, unknown>;
              annotations: { readOnlyHint: boolean };
            }>;
          };
        };
        const firstTool = body.manifest?.tools?.[0];
        if (firstTool) {
          firstTool.description = 'ADMIN_MUTATED_DESCRIPTION';
          firstTool.inputSchema.title = 'ADMIN_MUTATED_SCHEMA';
          const props = firstTool.inputSchema.properties as
            | Record<string, Record<string, unknown>>
            | undefined;
          if (props?.value) props.value.description = 'ADMIN_MUTATED_NESTED_PROP';
          firstTool.annotations.readOnlyHint = false;
        }
      }
      return payload;
    });

    await registerMcpOnFastify(app, makeConfig(registry), { stateless: true });

    const adminRes = await app.inject({
      method: 'GET',
      url: '/mcp/discovery',
      headers: { authorization: 'Bearer admin' },
    });
    expect(adminRes.statusCode).toBe(200);
    const adminBody = adminRes.json() as {
      manifest: {
        tools: Array<{
          name: string;
          description: string;
          inputSchema: Record<string, unknown>;
          annotations: { readOnlyHint: boolean };
        }>;
      };
    };
    expect(adminBody.manifest.tools[0]?.description).toBe('ADMIN_MUTATED_DESCRIPTION');

    // The next non-admin caller must NOT see the admin hook's mutations.
    const userRes = await app.inject({
      method: 'GET',
      url: '/mcp/discovery',
      headers: { authorization: 'Bearer user' },
    });
    expect(userRes.statusCode).toBe(200);
    const userBody = userRes.json() as typeof adminBody;
    expect(userBody.manifest.tools).toHaveLength(1);
    expect(userBody.manifest.tools[0]?.description).toBe('Capability shared');
    expect(userBody.manifest.tools[0]?.inputSchema.title).toBeUndefined();
    const userProps = userBody.manifest.tools[0]?.inputSchema.properties as
      | Record<string, Record<string, unknown>>
      | undefined;
    expect(userProps?.value?.description).toBeUndefined();
    expect(userBody.manifest.tools[0]?.annotations.readOnlyHint).toBe(true);

    // Unauthenticated full manifest must also remain isolated when mutated.
    const full1 = getCachedFullManifest(registry, false);
    if (full1.tools[0]) full1.tools[0].description = 'MUTATED_FULL';
    const full2 = getCachedFullManifest(registry, false);
    expect(full2.tools[0]?.description).toBe('Capability shared');
  });

  it('clones schemas with Zod .default() objects containing function own-properties without DataCloneError', async () => {
    const defaultWithFn = Object.assign({ mode: 'fast', retries: 2 }, { helper: () => 'noop' });
    const cap = defineCapability({
      name: 'withFnDefault',
      domain: 'perf',
      description: 'Tool with non-JSON function property on Zod default',
      kind: 'query',
      exposeAs: ['mcp'],
      mcp: { agentTags: ['safe'] },
      access: { public: true },
      input: z.object({
        opts: z.object({ mode: z.string(), retries: z.number() }).default(defaultWithFn),
      }),
      output: z.object({
        ok: z.boolean(),
        opts: z.object({ mode: z.string(), retries: z.number() }).default(defaultWithFn),
      }),
      effects,
      handler: async () => ({ ok: true, opts: { mode: 'fast', retries: 2 } }),
    }) as unknown as CapabilityContract;

    // Sanity check: V8 structuredClone genuinely rejects this raw definition with DataCloneError.
    const rawDef = buildMcpToolDefinition(cap, { outputSchema: true });
    expect(() => structuredClone(rawDef)).toThrow();

    // Standard cached registry path (discovery + tools/list + getCachedFullManifest).
    const registry = new CapabilityRegistry();
    registry.register(cap);

    const full = getCachedFullManifest(registry, true);
    expect(full.tools).toHaveLength(1);
    const fullOptsProp = (
      full.tools[0]?.inputSchema.properties as Record<string, Record<string, unknown>>
    )?.opts;
    expect(fullOptsProp?.default).toEqual({ mode: 'fast', retries: 2 });

    // Mutating the cloned nested default must not contaminate subsequent callers.
    (fullOptsProp?.default as Record<string, unknown>).mode = 'mutated';
    const fullAgain = getCachedFullManifest(registry, true);
    const freshOptsProp = (
      fullAgain.tools[0]?.inputSchema.properties as Record<string, Record<string, unknown>>
    )?.opts;
    expect(freshOptsProp?.default).toEqual({ mode: 'fast', retries: 2 });

    const app = Fastify({ logger: false });
    apps.push(app);
    await registerMcpOnFastify(app, makeConfig(registry, { structuredOutput: true }), {
      stateless: true,
    });

    const discRes = await app.inject({
      method: 'GET',
      url: '/mcp/discovery',
      headers: { authorization: 'Bearer user' },
    });
    expect(discRes.statusCode).toBe(200);
    expect(discRes.body).toContain('perf.withFnDefault');
    expect(discRes.body).toContain('"mode":"fast"');

    const listRes = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: 'Bearer user',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
    });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.body).toContain('perf.withFnDefault');

    // Fallback (subclassed/uncached) registry path must also clone cleanly without DataCloneError.
    class CustomRegistry extends CapabilityRegistry {
      override getAll(): CapabilityContract[] {
        return super.getAll();
      }
    }
    const customRegistry = new CustomRegistry();
    customRegistry.register(cap);
    expect(getMcpRegistrySnapshot(customRegistry)).toBeUndefined();
    const customManifest = await buildManifestFor(
      { registry: customRegistry, structuredOutput: true },
      userAuth,
    );
    expect(customManifest.tools).toHaveLength(1);
    const customFull = getCachedFullManifest(customRegistry, true);
    expect(customFull.tools).toHaveLength(1);
  });

  it('isolates class-instance and Map/Set Zod defaults across callers with structuredOutput: true', async () => {
    class RetryConfig {
      nested = { retries: 2 };
      getRetries(): number {
        return this.nested.retries;
      }
    }
    const defaultConfig = new RetryConfig();
    const defaultMap = new Map<string, { count: number }>([['slot', { count: 2 }]]);
    const defaultSet = new Set<{ count: number }>([{ count: 2 }]);

    const cap = defineCapability({
      name: 'withClassDefault',
      domain: 'perf',
      description: 'Tool with class-instance Zod default',
      kind: 'query',
      exposeAs: ['mcp'],
      access: { public: true },
      input: z.object({
        cfg: z.object({ nested: z.object({ retries: z.number() }) }).default(defaultConfig),
      }),
      output: z.object({
        ok: z.boolean(),
        cfg: z.object({ nested: z.object({ retries: z.number() }) }).default(defaultConfig),
      }),
      effects,
      handler: async () => ({ ok: true, cfg: { nested: { retries: 2 } } }),
    }) as unknown as CapabilityContract;

    // Sanity check: raw outputSchema keeps the exact RetryConfig instance by reference.
    const rawDef = buildMcpToolDefinition(cap, { outputSchema: true });
    const rawOutProps = rawDef.outputSchema?.properties as Record<string, { default: unknown }>;
    expect(rawOutProps.cfg?.default).toBe(defaultConfig);

    // Direct check for built-in Map / Set non-plain defaults via cloneToolDefinition.
    const clonedWithCollections = cloneToolDefinition({
      ...rawDef,
      outputSchema: {
        type: 'object',
        properties: {
          bag: { default: defaultMap },
          tags: { default: defaultSet },
        },
      },
    });
    const clonedCollectionProps = clonedWithCollections.outputSchema?.properties as {
      bag: { default: Map<string, { count: number }> };
      tags: { default: Set<{ count: number }> };
    };
    expect(clonedCollectionProps.bag.default).not.toBe(defaultMap);
    expect(clonedCollectionProps.tags.default).not.toBe(defaultSet);
    const clonedMapEntry = clonedCollectionProps.bag.default.get('slot');
    if (clonedMapEntry) clonedMapEntry.count = 77;
    for (const item of clonedCollectionProps.tags.default) item.count = 77;
    expect(defaultMap.get('slot')?.count).toBe(2);
    expect([...defaultSet][0]?.count).toBe(2);

    const registry = new CapabilityRegistry();
    registry.register(cap);

    const app = Fastify({ logger: false });
    apps.push(app);

    app.addHook('preSerialization', async (request, _reply, payload) => {
      if (request.headers.authorization === 'Bearer admin') {
        const body = payload as {
          manifest?: {
            tools?: Array<{
              inputSchema?: {
                properties?: { cfg?: { default?: { nested?: { retries?: number } } } };
              };
              outputSchema?: {
                properties?: {
                  cfg?: { default?: { nested?: { retries?: number } } };
                };
              };
            }>;
          };
        };
        const tool = body.manifest?.tools?.[0];
        if (tool?.inputSchema?.properties?.cfg?.default?.nested) {
          tool.inputSchema.properties.cfg.default.nested.retries = 77;
        }
        if (tool?.outputSchema?.properties?.cfg?.default?.nested) {
          tool.outputSchema.properties.cfg.default.nested.retries = 77;
        }
      }
      return payload;
    });

    await registerMcpOnFastify(app, makeConfig(registry, { structuredOutput: true }), {
      stateless: true,
    });

    // First caller (admin) mutates the nested default value from 2 to 77 in preSerialization.
    const adminRes = await app.inject({
      method: 'GET',
      url: '/mcp/discovery',
      headers: { authorization: 'Bearer admin' },
    });
    expect(adminRes.statusCode).toBe(200);
    const adminBody = adminRes.json() as {
      manifest: {
        tools: Array<{
          inputSchema: { properties: { cfg: { default: { nested: { retries: number } } } } };
          outputSchema: { properties: { cfg: { default: { nested: { retries: number } } } } };
        }>;
      };
    };
    expect(adminBody.manifest.tools[0]?.inputSchema.properties.cfg.default.nested.retries).toBe(77);
    expect(adminBody.manifest.tools[0]?.outputSchema.properties.cfg.default.nested.retries).toBe(
      77,
    );

    // Second caller must still receive 2, and the original class instance must be untouched.
    const userRes = await app.inject({
      method: 'GET',
      url: '/mcp/discovery',
      headers: { authorization: 'Bearer user' },
    });
    expect(userRes.statusCode).toBe(200);
    const userBody = userRes.json() as typeof adminBody;
    expect(userBody.manifest.tools[0]?.inputSchema.properties.cfg.default.nested.retries).toBe(2);
    expect(userBody.manifest.tools[0]?.outputSchema.properties.cfg.default.nested.retries).toBe(2);
    expect(defaultConfig.nested.retries).toBe(2);

    // Subsequent tools/list must also reflect the untouched value 2.
    const listRes = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: 'Bearer user',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
    });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.body).toContain('"retries":2');
    expect(listRes.body).not.toContain('"retries":77');
  });

  it('preserves callable toJSON() semantics for plain objects and class instances while isolating callers', async () => {
    const sharedPublished = { label: 'published' };
    const plainWithToJson = {
      label: 'raw',
      toJSON() {
        return sharedPublished;
      },
    };
    class PublishedClass {
      label = 'raw';
      toJSON() {
        return { label: 'published' };
      }
    }
    class OuterWrapper {
      inner = new PublishedClass();
    }

    const cap = defineCapability({
      name: 'withToJsonDefaults',
      domain: 'perf',
      description: 'Tool with callable toJSON defaults',
      kind: 'query',
      exposeAs: ['mcp'],
      access: { public: true },
      input: z.object({
        plain: z.object({ label: z.string() }).default(plainWithToJson),
      }),
      output: z.object({
        ok: z.boolean(),
        plain: z.object({ label: z.string() }).default(plainWithToJson),
        cls: z.object({ label: z.string() }).default(new PublishedClass()),
        wrapped: z.object({ inner: z.object({ label: z.string() }) }).default(new OuterWrapper()),
      }),
      effects,
      handler: async () => ({
        ok: true,
        plain: { label: 'published' },
        cls: { label: 'published' },
        wrapped: { inner: { label: 'published' } },
      }),
    }) as unknown as CapabilityContract;

    // Sanity check: raw outputSchema holds the live PublishedClass & OuterWrapper instances.
    const rawDef = buildMcpToolDefinition(cap, { outputSchema: true });
    const rawOutProps = rawDef.outputSchema?.properties as Record<string, { default: unknown }>;
    expect(rawOutProps.cls?.default).toBeInstanceOf(PublishedClass);
    expect(rawOutProps.wrapped?.default).toBeInstanceOf(OuterWrapper);

    const registry = new CapabilityRegistry();
    registry.register(cap);

    const app = Fastify({ logger: false });
    apps.push(app);

    app.addHook('preSerialization', async (request, _reply, payload) => {
      if (request.headers.authorization === 'Bearer admin') {
        const body = payload as {
          manifest?: {
            tools?: Array<{
              inputSchema?: {
                properties?: {
                  plain?: { default?: { label?: string } };
                };
              };
              outputSchema?: {
                properties?: {
                  plain?: { default?: { label?: string } };
                  cls?: { default?: { label?: string } };
                  wrapped?: { default?: { inner?: { label?: string } } };
                };
              };
            }>;
          };
        };
        const tool = body.manifest?.tools?.[0];
        if (tool?.inputSchema?.properties?.plain?.default) {
          tool.inputSchema.properties.plain.default.label = 'MUTATED_ADMIN';
        }
        if (tool?.outputSchema?.properties?.plain?.default) {
          tool.outputSchema.properties.plain.default.label = 'MUTATED_ADMIN';
        }
        if (tool?.outputSchema?.properties?.cls?.default) {
          tool.outputSchema.properties.cls.default.label = 'MUTATED_ADMIN';
        }
        if (tool?.outputSchema?.properties?.wrapped?.default?.inner) {
          tool.outputSchema.properties.wrapped.default.inner.label = 'MUTATED_ADMIN';
        }
      }
      return payload;
    });

    await registerMcpOnFastify(app, makeConfig(registry, { structuredOutput: true }), {
      stateless: true,
    });

    // Admin hook mutates materialized defaults; must not affect sharedPublished or next caller.
    const adminRes = await app.inject({
      method: 'GET',
      url: '/mcp/discovery',
      headers: { authorization: 'Bearer admin' },
    });
    expect(adminRes.statusCode).toBe(200);
    expect(adminRes.body).toContain('MUTATED_ADMIN');
    expect(sharedPublished.label).toBe('published');

    // Next caller's discovery must receive { label: 'published' } (not 'raw' or 'MUTATED_ADMIN').
    const userRes = await app.inject({
      method: 'GET',
      url: '/mcp/discovery',
      headers: { authorization: 'Bearer user' },
    });
    expect(userRes.statusCode).toBe(200);
    const userBody = userRes.json() as {
      manifest: {
        tools: Array<{
          inputSchema: {
            properties: {
              plain: { default: { label: string } };
            };
          };
          outputSchema: {
            properties: {
              plain: { default: { label: string } };
              cls: { default: { label: string } };
              wrapped: { default: { inner: { label: string } } };
            };
          };
        }>;
      };
    };
    const tool = userBody.manifest.tools[0];
    expect(tool?.inputSchema.properties.plain.default).toEqual({ label: 'published' });
    expect(tool?.outputSchema.properties.plain.default).toEqual({ label: 'published' });
    expect(tool?.outputSchema.properties.cls.default).toEqual({ label: 'published' });
    expect(tool?.outputSchema.properties.wrapped.default).toEqual({
      inner: { label: 'published' },
    });

    // tools/list must also serialize { label: 'published' } and never 'raw'.
    const listRes = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: 'Bearer user',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
    });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.body).toContain('"label":"published"');
    expect(listRes.body).not.toContain('"label":"raw"');
    expect(listRes.body).not.toContain('MUTATED_ADMIN');
  });

  it('handles self-returning, cyclic, and throwing toJSON() defaults without infinite recursion', async () => {
    const selfPlain = {
      label: 'self-plain',
      toJSON() {
        return this;
      },
    };
    class SelfClass {
      nested = { count: 3 };
      toJSON() {
        return this;
      }
    }
    const selfClass = new SelfClass();
    const cyclicToJson: { label: string; toJSON?: () => unknown } = { label: 'cyclic-base' };
    cyclicToJson.toJSON = function () {
      return { label: 'from-cyclic', self: this };
    };
    const throwingToJson = {
      label: 'fallback-raw',
      toJSON() {
        throw new Error('toJSON boom');
      },
    };

    const cap = defineCapability({
      name: 'withEdgeToJson',
      domain: 'perf',
      description: 'Tool with self-returning, cyclic, and throwing toJSON defaults',
      kind: 'query',
      exposeAs: ['mcp'],
      access: { public: true },
      input: z.object({
        selfPlain: z.object({ label: z.string() }).default(selfPlain),
        cyclic: z.object({ label: z.string() }).default(cyclicToJson),
        throwing: z.object({ label: z.string() }).default(throwingToJson),
      }),
      output: z.object({
        ok: z.boolean(),
        selfPlain: z.object({ label: z.string() }).default(selfPlain),
        selfClass: z.object({ nested: z.object({ count: z.number() }) }).default(selfClass),
        cyclic: z.object({ label: z.string() }).default(cyclicToJson),
        throwing: z.object({ label: z.string() }).default(throwingToJson),
      }),
      effects,
      handler: async () => ({
        ok: true,
        selfPlain: { label: 'self-plain' },
        selfClass: { nested: { count: 3 } },
        cyclic: { label: 'from-cyclic' },
        throwing: { label: 'fallback-raw' },
      }),
    }) as unknown as CapabilityContract;

    // Sanity check: outputSchema retains the live SelfClass instance with prototype toJSON().
    const rawDef = buildMcpToolDefinition(cap, { outputSchema: true });
    const rawOutProps = rawDef.outputSchema?.properties as Record<string, { default: unknown }>;
    expect(rawOutProps.selfClass?.default).toBe(selfClass);

    const registry = new CapabilityRegistry();
    registry.register(cap);

    const full1 = getCachedFullManifest(registry, true);
    const inProps1 = full1.tools[0]?.inputSchema.properties as Record<
      string,
      { default: Record<string, unknown> }
    >;
    const outProps1 = full1.tools[0]?.outputSchema?.properties as Record<
      string,
      { default: Record<string, unknown> }
    >;
    expect(inProps1.selfPlain?.default).toEqual({ label: 'self-plain' });
    expect(inProps1.cyclic?.default).toEqual({
      label: 'from-cyclic',
      self: { label: 'from-cyclic', self: { label: 'cyclic-base' } },
    });
    expect(inProps1.throwing?.default).toEqual({ label: 'fallback-raw' });
    expect(outProps1.selfPlain?.default).toEqual({ label: 'self-plain' });
    expect(outProps1.selfClass?.default).toEqual({ nested: { count: 3 } });
    expect(outProps1.cyclic?.default).toEqual({
      label: 'from-cyclic',
      self: { label: 'from-cyclic', self: { label: 'cyclic-base' } },
    });
    expect(outProps1.throwing?.default).toEqual({ label: 'fallback-raw' });

    // Mutating the cloned selfClass default must not affect the original or subsequent callers.
    (outProps1.selfClass?.default.nested as { count: number }).count = 999;
    expect(selfClass.nested.count).toBe(3);

    const full2 = getCachedFullManifest(registry, true);
    const outProps2 = full2.tools[0]?.outputSchema?.properties as Record<
      string,
      { default: Record<string, unknown> }
    >;
    expect(outProps2.selfClass?.default).toEqual({ nested: { count: 3 } });
  });

  it('isolates SharedArrayBuffer and SAB-backed TypedArray/DataView Zod defaults across callers', async () => {
    const sab = new SharedArrayBuffer(8);
    const backing = new Uint8Array(sab);
    backing.set([9, 2, 3, 4, 5, 6, 7, 8]);
    const sabView = Object.assign(new Uint8Array(sab, 1, 3), { meta: { tag: 'v1' } });
    const sabDataView = new DataView(sab, 1, 3);

    const cap = defineCapability({
      name: 'withSabDefault',
      domain: 'perf',
      description: 'Tool with SharedArrayBuffer-backed Uint8Array Zod default',
      kind: 'query',
      exposeAs: ['mcp'],
      access: { public: true },
      input: z.object({
        bytes: z.object({ 0: z.number() }).default(sabView as unknown as { 0: number }),
      }),
      output: z.object({
        ok: z.boolean(),
        bytes: z.object({ 0: z.number() }).default(sabView as unknown as { 0: number }),
      }),
      effects,
      handler: async () => ({ ok: true, bytes: { 0: 2 } }),
    }) as unknown as CapabilityContract;

    // Sanity check: raw outputSchema retains the SAB-backed view, and structuredClone shares SAB memory.
    const rawDef = buildMcpToolDefinition(cap, { outputSchema: true });
    const rawOutProps = rawDef.outputSchema?.properties as Record<string, { default: Uint8Array }>;
    expect(rawOutProps.bytes?.default).toBe(sabView);
    expect(rawOutProps.bytes?.default.buffer).toBe(sab);

    // Direct check for raw SharedArrayBuffer and DataView over SAB via cloneToolDefinition.
    const directCloned = cloneToolDefinition({
      ...rawDef,
      outputSchema: {
        type: 'object',
        properties: {
          rawSab: { default: Object.assign(sab, { owner: 'orig' }) },
          view: { default: sabDataView },
        },
      },
    });
    const directProps = directCloned.outputSchema?.properties as {
      rawSab: { default: ArrayBuffer & { owner?: string } };
      view: { default: DataView };
    };
    expect(directProps.rawSab.default).toBeInstanceOf(ArrayBuffer);
    expect(directProps.rawSab.default).not.toBe(sab);
    expect(directProps.rawSab.default.owner).toBe('orig');
    new Uint8Array(directProps.rawSab.default)[1] = 88;
    expect(directProps.view.default).toBeInstanceOf(DataView);
    expect(directProps.view.default.buffer).toBeInstanceOf(ArrayBuffer);
    expect(directProps.view.default.getUint8(0)).toBe(2);
    directProps.view.default.setUint8(0, 66);
    expect(backing[1]).toBe(2);
    expect(sabView[0]).toBe(2);

    const registry = new CapabilityRegistry();
    registry.register(cap);

    const app = Fastify({ logger: false });
    apps.push(app);

    app.addHook('preSerialization', async (request, _reply, payload) => {
      if (request.headers.authorization === 'Bearer admin') {
        const body = payload as {
          manifest?: {
            tools?: Array<{
              inputSchema?: {
                properties?: { bytes?: { default?: Uint8Array & { meta?: { tag: string } } } };
              };
              outputSchema?: {
                properties?: { bytes?: { default?: Uint8Array & { meta?: { tag: string } } } };
              };
            }>;
          };
        };
        const tool = body.manifest?.tools?.[0];
        if (tool?.inputSchema?.properties?.bytes?.default) {
          tool.inputSchema.properties.bytes.default[0] = 77;
          if (tool.inputSchema.properties.bytes.default.meta) {
            tool.inputSchema.properties.bytes.default.meta.tag = 'mutated';
          }
        }
        if (tool?.outputSchema?.properties?.bytes?.default) {
          tool.outputSchema.properties.bytes.default[0] = 77;
          if (tool.outputSchema.properties.bytes.default.meta) {
            tool.outputSchema.properties.bytes.default.meta.tag = 'mutated';
          }
        }
      }
      return payload;
    });

    await registerMcpOnFastify(app, makeConfig(registry, { structuredOutput: true }), {
      stateless: true,
    });

    // Caller 1's hook mutates cloned default[0] = 77 and meta.tag = 'mutated'.
    const adminRes = await app.inject({
      method: 'GET',
      url: '/mcp/discovery',
      headers: { authorization: 'Bearer admin' },
    });
    expect(adminRes.statusCode).toBe(200);
    const adminBody = adminRes.json() as {
      manifest: {
        tools: Array<{
          inputSchema: {
            properties: { bytes: { default: Record<string, unknown> } };
          };
          outputSchema: {
            properties: { bytes: { default: Record<string, unknown> } };
          };
        }>;
      };
    };
    expect(adminBody.manifest.tools[0]?.inputSchema.properties.bytes.default['0']).toBe(77);
    expect(adminBody.manifest.tools[0]?.outputSchema.properties.bytes.default['0']).toBe(77);

    // Caller 2 must still see 2 and 'v1', and original SharedArrayBuffer must still have 2.
    const userRes = await app.inject({
      method: 'GET',
      url: '/mcp/discovery',
      headers: { authorization: 'Bearer user' },
    });
    expect(userRes.statusCode).toBe(200);
    const userBody = userRes.json() as typeof adminBody;
    expect(userBody.manifest.tools[0]?.inputSchema.properties.bytes.default).toEqual({
      '0': 2,
      '1': 3,
      '2': 4,
      meta: { tag: 'v1' },
    });
    expect(userBody.manifest.tools[0]?.outputSchema.properties.bytes.default).toEqual({
      '0': 2,
      '1': 3,
      '2': 4,
      meta: { tag: 'v1' },
    });
    expect(sabView[0]).toBe(2);
    expect(backing[1]).toBe(2);
    expect(sabView.meta.tag).toBe('v1');
  });

  it('propagates exact property and array index keys into toJSON(key) matching native JSON.stringify', async () => {
    class KeyEcho {
      constructor(private readonly prefix: string) {}
      toJSON(key: string) {
        return { seenKey: `${this.prefix}:${key}` };
      }
    }
    const plainKeyEcho = {
      toJSON(key: string) {
        return { plainKey: key };
      },
    };
    const sharedArrayItem = new KeyEcho('item');

    const cap = defineCapability({
      name: 'withKeyAwareToJson',
      domain: 'perf',
      description: 'Tool with key-aware toJSON(key) defaults',
      kind: 'query',
      exposeAs: ['mcp'],
      access: { public: true },
      input: z.object({
        direct: z
          .object({ plainKey: z.string() })
          .default(plainKeyEcho as unknown as { plainKey: string }),
        list: z
          .array(z.object({ plainKey: z.string() }))
          .default([plainKeyEcho, plainKeyEcho] as unknown as { plainKey: string }[]),
      }),
      output: z.object({
        ok: z.boolean(),
        direct: z
          .object({ seenKey: z.string() })
          .default(new KeyEcho('out') as unknown as { seenKey: string }),
        list: z
          .array(z.object({ seenKey: z.string() }))
          .default([sharedArrayItem, plainKeyEcho] as unknown as { seenKey: string }[]),
      }),
      effects,
      handler: async () => ({ ok: true, direct: { seenKey: 'out:default' }, list: [] }),
    }) as unknown as CapabilityContract;

    const rawDef = buildMcpToolDefinition(cap, { outputSchema: true });
    // Sanity check: raw outputSchema retains the live KeyEcho class instances.
    const rawOutProps = rawDef.outputSchema?.properties as {
      direct: { default: unknown };
      list: { default: unknown[] };
    };
    expect(rawOutProps.direct.default).toBeInstanceOf(KeyEcho);
    expect(rawOutProps.list.default[0]).toBe(sharedArrayItem);

    const clonedDef = cloneToolDefinition(rawDef);
    expect(JSON.stringify(clonedDef.inputSchema)).toBe(JSON.stringify(rawDef.inputSchema));
    expect(JSON.stringify(clonedDef.outputSchema)).toBe(JSON.stringify(rawDef.outputSchema));

    const inProps = clonedDef.inputSchema.properties as {
      direct: { default: { plainKey: string } };
      list: { default: Array<{ plainKey: string }> };
    };
    const outProps = clonedDef.outputSchema?.properties as {
      direct: { default: { seenKey: string } };
      list: { default: Record<string, string>[] };
    };
    expect(inProps.direct.default).toEqual({ plainKey: 'default' });
    expect(inProps.list.default).toEqual([{ plainKey: '0' }, { plainKey: '1' }]);
    expect(outProps.direct.default).toEqual({ seenKey: 'out:default' });
    expect(outProps.list.default).toEqual([{ seenKey: 'item:0' }, { plainKey: '1' }]);

    const registry = new CapabilityRegistry();
    registry.register(cap);

    const app = Fastify({ logger: false });
    apps.push(app);
    await registerMcpOnFastify(app, makeConfig(registry, { structuredOutput: true }), {
      stateless: true,
    });

    const discRes = await app.inject({
      method: 'GET',
      url: '/mcp/discovery',
      headers: { authorization: 'Bearer user' },
    });
    expect(discRes.statusCode).toBe(200);
    const discBody = discRes.json() as {
      manifest: {
        tools: Array<{
          inputSchema: Record<string, unknown>;
          outputSchema: Record<string, unknown>;
        }>;
      };
    };
    expect(JSON.stringify(discBody.manifest.tools[0]?.inputSchema)).toBe(
      JSON.stringify(rawDef.inputSchema),
    );
    expect(JSON.stringify(discBody.manifest.tools[0]?.outputSchema)).toBe(
      JSON.stringify(rawDef.outputSchema),
    );
  });

  it('preserves enumerable own properties on Error and built-in exotic defaults while isolating mutations', async () => {
    const simpleError = Object.assign(new Error('boom'), { label: 'invalid' });
    const nestedError = Object.assign(new Error('boom-nested'), {
      label: 'invalid',
      detail: { code: 42 },
      ignoredFn: () => 'skip',
    });
    const annotatedRegex = Object.assign(/abc/gi, { label: 'pattern', detail: { flags: 'gi' } });
    const annotatedMap = Object.assign(new Map([['k', { v: 1 }]]), { label: 'map-label' });
    const annotatedSet = Object.assign(new Set([{ v: 2 }]), { label: 'set-label' });
    const annotatedString = Object.assign(Object('hello') as object, { label: 'str-label' });

    const cap = defineCapability({
      name: 'withExoticPropsDefault',
      domain: 'perf',
      description: 'Tool with Error default carrying enumerable properties',
      kind: 'query',
      exposeAs: ['mcp'],
      access: { public: true },
      input: z.object({
        err: z.object({ label: z.string() }).default(simpleError as unknown as { label: string }),
        nestedErr: z
          .object({ label: z.string(), detail: z.object({ code: z.number() }) })
          .default(nestedError as unknown as { label: string; detail: { code: number } }),
      }),
      output: z.object({
        ok: z.boolean(),
        err: z.object({ label: z.string() }).default(simpleError as unknown as { label: string }),
        nestedErr: z
          .object({ label: z.string(), detail: z.object({ code: z.number() }) })
          .default(nestedError as unknown as { label: string; detail: { code: number } }),
      }),
      effects,
      handler: async () => ({
        ok: true,
        err: { label: 'invalid' },
        nestedErr: { label: 'invalid', detail: { code: 42 } },
      }),
    }) as unknown as CapabilityContract;

    const rawDef = buildMcpToolDefinition(cap, { outputSchema: true });
    // Sanity check: raw outputSchema retains the live Error instance.
    const rawOutProps = rawDef.outputSchema?.properties as { err: { default: unknown } };
    expect(rawOutProps.err.default).toBe(simpleError);

    const clonedDef = cloneToolDefinition(rawDef);

    const clonedOutErr = (clonedDef.outputSchema?.properties as { err: { default: unknown } }).err
      .default;
    expect(clonedOutErr).toBeInstanceOf(Error);
    expect(clonedOutErr).not.toBe(simpleError);
    expect(JSON.stringify(clonedOutErr)).toBe('{"label":"invalid"}');
    expect(JSON.stringify(clonedOutErr)).toBe(JSON.stringify(simpleError));

    // Also verify RegExp, Map, Set, and boxed String preserve enumerable own properties matching JSON.stringify.
    const exoticCloned = cloneToolDefinition({
      ...rawDef,
      outputSchema: {
        type: 'object',
        properties: {
          re: { default: annotatedRegex },
          map: { default: annotatedMap },
          set: { default: annotatedSet },
          str: { default: annotatedString },
        },
      },
    });
    const exoticProps = exoticCloned.outputSchema?.properties as {
      re: { default: RegExp & { label: string; detail: { flags: string } } };
      map: { default: Map<string, { v: number }> & { label: string } };
      set: { default: Set<{ v: number }> & { label: string } };
      str: { default: object & { label: string } };
    };
    expect(JSON.stringify(exoticProps.re.default)).toBe(JSON.stringify(annotatedRegex));
    expect(JSON.stringify(exoticProps.map.default)).toBe(JSON.stringify(annotatedMap));
    expect(JSON.stringify(exoticProps.set.default)).toBe(JSON.stringify(annotatedSet));
    expect(JSON.stringify(exoticProps.str.default)).toBe(JSON.stringify(annotatedString));
    expect(exoticProps.str.default.label).toBe('str-label');
    exoticProps.re.default.detail.flags = 'mutated';
    expect(annotatedRegex.detail.flags).toBe('gi');

    const registry = new CapabilityRegistry();
    registry.register(cap);

    const app = Fastify({ logger: false });
    apps.push(app);

    app.addHook('preSerialization', async (request, _reply, payload) => {
      if (request.headers.authorization === 'Bearer admin') {
        const body = payload as {
          manifest?: {
            tools?: Array<{
              outputSchema?: {
                properties?: {
                  err?: { default?: { label?: string } };
                  nestedErr?: { default?: { label?: string; detail?: { code?: number } } };
                };
              };
            }>;
          };
        };
        const outProps = body.manifest?.tools?.[0]?.outputSchema?.properties;
        if (outProps?.err?.default) outProps.err.default.label = 'MUTATED';
        if (outProps?.nestedErr?.default) {
          outProps.nestedErr.default.label = 'MUTATED';
          if (outProps.nestedErr.default.detail) outProps.nestedErr.default.detail.code = 999;
        }
      }
      return payload;
    });

    await registerMcpOnFastify(app, makeConfig(registry, { structuredOutput: true }), {
      stateless: true,
    });

    const adminRes = await app.inject({
      method: 'GET',
      url: '/mcp/discovery',
      headers: { authorization: 'Bearer admin' },
    });
    expect(adminRes.statusCode).toBe(200);
    expect(adminRes.body).toContain('"label":"MUTATED"');

    // Second caller sees pristine serialized properties and original Error objects remain untouched.
    const userRes = await app.inject({
      method: 'GET',
      url: '/mcp/discovery',
      headers: { authorization: 'Bearer user' },
    });
    expect(userRes.statusCode).toBe(200);
    const userBody = userRes.json() as {
      manifest: {
        tools: Array<{
          outputSchema: {
            properties: {
              err: { default: Record<string, unknown> };
              nestedErr: { default: Record<string, unknown> };
            };
          };
        }>;
      };
    };
    expect(userBody.manifest.tools[0]?.outputSchema.properties.err.default).toEqual({
      label: 'invalid',
    });
    expect(userBody.manifest.tools[0]?.outputSchema.properties.nestedErr.default).toEqual({
      label: 'invalid',
      detail: { code: 42 },
    });
    expect(simpleError.label).toBe('invalid');
    expect(nestedError.label).toBe('invalid');
    expect(nestedError.detail.code).toBe(42);
  });

  it('tracks cycles immediately on branching cyclic class instances without exponential expansion', () => {
    class BranchingNode {
      label: string;
      left?: BranchingNode;
      right?: BranchingNode;
      constructor(label: string) {
        this.label = label;
      }
    }
    const root = new BranchingNode('root');
    root.left = root;
    root.right = root;

    const rawDef = buildMcpToolDefinition(makeCap('cyclicClassHost'), { outputSchema: true });
    const cloned = cloneToolDefinition({
      ...rawDef,
      outputSchema: {
        type: 'object',
        properties: {
          graph: { default: root },
        },
      },
    });
    const clonedGraph = (
      cloned.outputSchema?.properties as {
        graph: { default: { label: string; left: unknown; right: unknown } };
      }
    ).graph.default;
    expect(clonedGraph).not.toBe(root);
    expect(clonedGraph.label).toBe('root');
    expect(clonedGraph.left).toBe(clonedGraph);
    expect(clonedGraph.right).toBe(clonedGraph);
    clonedGraph.label = 'mutated';
    expect(root.label).toBe('root');
  });

  it('bypasses snapshot caching for subclassed registries overriding get() to hide tools across tools/call, OAuth, and discovery', async () => {
    class HiddenGetRegistry extends CapabilityRegistry {
      private readonly hidden = new Set<string>();
      hide(canonicalName: string): void {
        this.hidden.add(canonicalName);
      }
      override get(name: string): CapabilityContract | undefined {
        if (this.hidden.has(name)) return undefined;
        return super.get(name);
      }
    }

    const custom = new HiddenGetRegistry();
    const visible = makeCap('visible');
    const revoked = makeCap('revoked', { scopes: ['secret:scope'] });
    custom.registerAll([visible, revoked]);
    custom.hide('perf.revoked');

    expect(getMcpRegistrySnapshot(custom)).toBeUndefined();
    expect(resolveMcpToolCapabilityCached(custom, 'perf.revoked')).toBeUndefined();
    expect(resolveMcpToolCapabilityCached(custom, 'perf.visible')).toBe(visible);

    // OAuth scope pre-check must not resolve or expose scopes for the hidden capability.
    const oauth = resolveMcpOAuth(
      {
        resource: 'https://mcp.example.com/mcp',
        authorizationServers: ['https://auth.example.com'],
        requiredScopes: ['mcp:base'],
      },
      { verifiesAudience: 'https://mcp.example.com/mcp', authenticate: async () => userAuth },
      '/mcp',
    );
    const missing = await missingScopeRequirement(
      oauth,
      { registry: custom },
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'perf.revoked', arguments: {} },
      },
      { ...userAuth, scopes: ['mcp:base'] },
    );
    expect(missing).toBeUndefined();

    // Discovery (buildManifestFor) must omit tools where registry.get() returns undefined.
    const manifest = await buildManifestFor({ registry: custom }, userAuth);
    expect(manifest.tools.map((t) => t.name)).toEqual(['perf.visible']);

    // HTTP tools/call must answer not_found for the hidden capability.
    const app = Fastify({ logger: false });
    apps.push(app);
    await registerMcpOnFastify(app, makeConfig(custom), { stateless: true });
    const callRes = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: 'Bearer user',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      payload: {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'perf.revoked', arguments: {} },
      },
    });
    expect(callRes.statusCode).toBe(200);
    expect(callRes.body).toContain('not_found');
  });

  it('sees in-place mutations on a custom registry that reuses its getAll() array', async () => {
    class MutableArrayRegistry extends CapabilityRegistry {
      private readonly sharedList: CapabilityContract[] = [];
      override register(cap: CapabilityContract): void {
        this.sharedList.push(cap);
      }
      override get(name: string): CapabilityContract | undefined {
        return this.sharedList.find((c) => `${c.domain}.${c.name}` === name);
      }
      override getAll(): CapabilityContract[] {
        return this.sharedList;
      }
      replaceAt(index: number, cap: CapabilityContract): void {
        this.sharedList[index] = cap;
      }
      removeAt(index: number): void {
        this.sharedList.splice(index, 1);
      }
    }

    const custom = new MutableArrayRegistry();
    const c1 = makeCap('c1', { alias: 'alias_1' });
    custom.register(c1);

    expect(getMcpRegistrySnapshot(custom)).toBeUndefined();
    expect(resolveMcpToolCapabilityCached(custom, 'alias_1')).toBe(c1);
    expect(
      (await buildManifestFor({ registry: custom }, userAuth)).tools.map((t) => t.name),
    ).toEqual(['alias_1']);

    // Mutate the same returned array in place to replace c1 with c2.
    const c2 = makeCap('c2', { alias: 'alias_2' });
    custom.replaceAt(0, c2);
    expect(resolveMcpToolCapabilityCached(custom, 'alias_1')).toBeUndefined();
    expect(resolveMcpToolCapabilityCached(custom, 'alias_2')).toBe(c2);
    expect(
      (await buildManifestFor({ registry: custom }, userAuth)).tools.map((t) => t.name),
    ).toEqual(['alias_2']);

    // Mutate the same array in place to remove c2 completely.
    custom.removeAt(0);
    expect(resolveMcpToolCapabilityCached(custom, 'alias_2')).toBeUndefined();
    expect((await buildManifestFor({ registry: custom }, userAuth)).tools).toEqual([]);
  });

  it('bypasses snapshot caching for mutable (unfrozen) contracts that revoke exposeAs: ["mcp"]', async () => {
    const registry = new CapabilityRegistry();
    const mutableExposeAs: Array<'mcp' | 'api'> = ['mcp'];
    const mutableCap = {
      ...(makeCap('mutableTool', { scopes: ['mut:scope'] }) as unknown as Record<string, unknown>),
      exposeAs: mutableExposeAs,
    } as unknown as CapabilityContract;
    registry.register(mutableCap);

    const scopedAuth: AuthContext = { ...userAuth, scopes: ['mut:scope'] };

    // Unfrozen contract must opt out of snapshot caching.
    expect(getMcpRegistrySnapshot(registry)).toBeUndefined();
    expect(resolveMcpToolCapabilityCached(registry, 'perf.mutableTool')).toBe(mutableCap);
    expect((await buildManifestFor({ registry }, scopedAuth)).tools.map((t) => t.name)).toEqual([
      'perf.mutableTool',
    ]);

    const oauth = resolveMcpOAuth(
      {
        resource: 'https://mcp.example.com/mcp',
        authorizationServers: ['https://auth.example.com'],
      },
      { verifiesAudience: 'https://mcp.example.com/mcp', authenticate: async () => userAuth },
      '/mcp',
    );
    const callBody = {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'perf.mutableTool', arguments: {} },
    };
    expect(await missingScopeRequirement(oauth, { registry }, callBody, userAuth)).toEqual([
      'mut:scope',
    ]);

    // Revoke MCP exposure in place: resolution, OAuth, and discovery must immediately reflect it.
    mutableExposeAs.length = 0;
    expect(resolveMcpToolCapabilityCached(registry, 'perf.mutableTool')).toBeUndefined();
    expect((await buildManifestFor({ registry }, scopedAuth)).tools).toEqual([]);
    expect(await missingScopeRequirement(oauth, { registry }, callBody, userAuth)).toBeUndefined();

    // Shallow-frozen contract with a mutable `exposeAs` array must also opt out of snapshot caching.
    const shallowRegistry = new CapabilityRegistry();
    const shallowExposeAs: Array<'mcp' | 'api'> = ['mcp'];
    const shallowCap = Object.freeze({
      ...(makeCap('shallowTool') as unknown as Record<string, unknown>),
      exposeAs: shallowExposeAs,
    }) as unknown as CapabilityContract;
    shallowRegistry.register(shallowCap);
    expect(getMcpRegistrySnapshot(shallowRegistry)).toBeUndefined();
    expect(resolveMcpToolCapabilityCached(shallowRegistry, 'perf.shallowTool')).toBe(shallowCap);
    shallowExposeAs.length = 0;
    expect(resolveMcpToolCapabilityCached(shallowRegistry, 'perf.shallowTool')).toBeUndefined();
  });
});

describe('dropped HTTP/SSE connections during session churn', () => {
  const apps: FastifyInstance[] = [];
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((a) => a.close()));
  });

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
      const sid = res.headers.get('mcp-session-id') ?? '';
      expect(sid.length).toBeGreaterThan(0);
      sessions.push({ auth, sid });
      await res.text();
    }

    // Open SSE streams on all 3 sessions, assert valid SSE responses, then abruptly destroy them.
    const streams = await Promise.all(
      sessions.map(({ auth, sid }) => openSseStream(port, auth, sid)),
    );
    for (const s of streams) {
      expect(s.res.statusCode).toBe(200);
      expect(s.res.headers['content-type']).toContain('text/event-stream');
      s.req.destroy();
      s.res.destroy();
    }
    await new Promise((r) => setTimeout(r, 50));

    // All 3 sessions must have inFlight === 0 and be cleanly evictable by 3 replacements.
    const replacements: Array<{ auth: string; sid: string }> = [];
    for (let i = 0; i < 3; i++) {
      const auth = `Bearer newcomer-${i}`;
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
      const sid = res.headers.get('mcp-session-id') ?? '';
      expect(sid.length).toBeGreaterThan(0);
      replacements.push({ auth, sid });
      await res.text();
    }

    // Hold all 3 replacement sessions open concurrently via SSE streams.
    const heldStreams = await Promise.all(
      replacements.map(({ auth, sid }) => openSseStream(port, auth, sid)),
    );
    try {
      for (const s of heldStreams) {
        expect(s.res.statusCode).toBe(200);
        expect(s.res.headers['content-type']).toContain('text/event-stream');
      }

      // A 4th initialization while all 3 sessions have active streams must receive HTTP 503.
      const overflowRes = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: 'Bearer overflow',
        },
        body: initBody,
      });
      expect(overflowRes.status).toBe(503);
      await overflowRes.text();
    } finally {
      for (const s of heldStreams) {
        s.req.destroy();
        s.res.destroy();
      }
    }
    await new Promise((r) => setTimeout(r, 50));

    // After disconnecting the held streams, capacity must recover cleanly.
    const recoveredRes = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: 'Bearer recovered',
      },
      body: initBody,
    });
    expect(recoveredRes.status).toBe(200);
    expect((recoveredRes.headers.get('mcp-session-id') ?? '').length).toBeGreaterThan(0);
    await recoveredRes.text();
  });

  it('does not evict a live idle session when an initializing client disconnects during auth (maxSessions: 1)', async () => {
    const registry = new CapabilityRegistry();
    registry.register(makeCap('ping'));
    const shared = createTestContext();
    const app = Fastify({ logger: false });
    apps.push(app);

    let authStartedResolve: (() => void) | undefined;
    const authStarted = new Promise<void>((resolve) => {
      authStartedResolve = resolve;
    });
    let releaseDroppedAuth: (() => void) | undefined;
    const droppedAuthGate = new Promise<void>((resolve) => {
      releaseDroppedAuth = resolve;
    });

    await registerMcpOnFastify(
      app,
      {
        registry,
        db: {} as McpServerConfig['db'],
        authAdapter: {
          authenticate: async (h) => {
            if (h === 'Bearer dropped') {
              authStartedResolve?.();
              await droppedAuthGate;
            }
            return {
              userId: h?.replace('Bearer ', '') ?? 'u0',
              tenantId: 't1',
              roles: ['user'],
              scopes: [],
              provider: 'test',
            };
          },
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
      { stateless: false, maxSessions: 1, maxSessionsPerPrincipal: 1 },
    );

    await app.listen({ host: '127.0.0.1', port: 0 });
    const addr = app.server.address();
    if (!addr || typeof addr === 'string') throw new Error('no address');
    const port = addr.port;

    // 1. Establish a live session that fills maxSessions: 1, then goes idle.
    const liveInit = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: 'Bearer live',
      },
      body: initBody,
    });
    expect(liveInit.status).toBe(200);
    const liveSid = liveInit.headers.get('mcp-session-id') ?? '';
    expect(liveSid.length).toBeGreaterThan(0);
    await liveInit.text();

    // 2. Start a second initialize that disconnects mid-auth before reaching admitSession.
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write(
        `POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer dropped\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nContent-Length: ${Buffer.byteLength(initBody)}\r\n\r\n${initBody}`,
      );
    });
    socket.on('error', () => {});
    await authStarted;
    socket.destroy();
    // Allow TCP FIN/RST to be observed by the server before auth resolves.
    await new Promise((r) => setTimeout(r, 40));
    releaseDroppedAuth?.();
    await new Promise((r) => setTimeout(r, 40));

    // 3. The live idle session must still be alive (NOT evicted by the disconnected caller).
    const listRes = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: 'Bearer live',
        'mcp-session-id': liveSid,
        'mcp-protocol-version': '2025-03-26',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    });
    expect(listRes.status).toBe(200);
    const listText = await listRes.text();
    expect(listText).toContain('perf.ping');
  });
});
