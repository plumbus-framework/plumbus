import { mockAI } from '@plumbus/core/testing';
import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { registerVoiceCloneRoutes } from '../../index.js';
import type { VoiceCloneProvider } from '../../types/clone.js';
import type { RegisterVoiceCloneRoutesOpts } from '../../types/http.js';
import { cloneImpl, cloneRegistry } from './clone-fixtures.js';
import { depsFromAuth } from './http-fixtures.js';

function cloneApp({
  owner = 'user-a',
  vendor = {},
  listOwnedClones = async () => [],
}: {
  owner?: string;
  vendor?: Partial<VoiceCloneProvider>;
  listOwnedClones?: RegisterVoiceCloneRoutesOpts['listOwnedClones'];
} = {}) {
  const app = Fastify();
  registerVoiceCloneRoutes(
    app,
    {
      db: null as never,
      authAdapter: {
        authenticate: async (header) =>
          header === 'Bearer t'
            ? { userId: 'user-a', roles: [], scopes: [], provider: 'test' }
            : null,
      },
      createDependencies: depsFromAuth,
    },
    {
      providers: { providers: { 'fake-clone': { apiKey: 'k' } } },
      registry: cloneRegistry(cloneImpl(vendor)),
      access: { public: true },
      resolveCloneOwner: async () => owner,
      afterCloneCreate: async () => {},
      listOwnedClones,
    },
  );
  return app;
}

describe('registerVoiceCloneRoutes', () => {
  it('returns 401 when unauthenticated', async () => {
    const app = cloneApp();
    const res = await app.inject({ method: 'GET', url: '/api/voice/providers/fake-clone/clones' });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it('returns 403 on ownership mismatch', async () => {
    const app = cloneApp({
      owner: 'user-b',
      vendor: {
        async get() {
          return { id: 'v1', providerId: 'fake-clone', displayName: 'v1', status: 'ready' };
        },
      },
    });
    const res = await app.inject({
      method: 'GET',
      url: '/api/voice/providers/fake-clone/clones/v1',
      headers: { authorization: 'Bearer t' },
    });
    expect(res.statusCode).toBe(403);
    await app.close();
  });

  it('lists only via listOwnedClones', async () => {
    const listSpy = vi.fn(async () => [
      {
        id: 'owned',
        providerId: 'fake-clone',
        displayName: 'owned',
        status: 'ready' as const,
      },
    ]);
    const app = cloneApp({
      listOwnedClones: listSpy,
      vendor: {
        async list() {
          return {
            voices: [
              {
                id: 'all-account',
                providerId: 'fake-clone',
                displayName: 'leak',
                status: 'ready',
              },
            ],
          };
        },
      },
    });
    const res = await app.inject({
      method: 'GET',
      url: '/api/voice/providers/fake-clone/clones',
      headers: { authorization: 'Bearer t' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      voices: [
        {
          id: 'owned',
          providerId: 'fake-clone',
          displayName: 'owned',
          status: 'ready',
        },
      ],
    });
    expect(listSpy).toHaveBeenCalled();
    await app.close();
  });

  it('omits synthesize-reference when referenceAccess is unset', async () => {
    const app = cloneApp();
    const res = await app.inject({
      method: 'POST',
      url: '/api/voice/providers/fake-clone/synthesize-reference',
      headers: { authorization: 'Bearer t' },
    });
    expect(res.statusCode).toBe(404);
    await app.close();
  });
});

it.each([
  true,
  false,
])('attributes reference synthesis when a ledger is configured=%s', async (withLedger) => {
  const app = Fastify();
  app.decorateRequest('file', async () => ({
    filename: 'sample.wav',
    mimetype: 'audio/wav',
    fields: { text: { value: 'Hello' }, model: { value: 'local-model' } },
    file: (async function* () {
      yield Buffer.from('audio');
    })(),
  }));
  const recordProviderCost = vi.fn(async () => {});
  registerVoiceCloneRoutes(
    app,
    {
      db: {} as never,
      authAdapter: {
        authenticate: async () => ({
          userId: 'user',
          tenantId: 'tenant',
          roles: [],
          scopes: [],
          provider: 'test',
        }),
      },
      createDependencies: (auth) => ({
        auth,
        data: {},
        ...(withLedger ? { ai: { ...mockAI(), recordProviderCost } } : {}),
      }),
    },
    {
      providers: { providers: {} },
      registry: cloneRegistry(),
      access: { public: true },
      referenceAccess: { public: true },
      resolveCloneOwner: async () => 'user',
      afterCloneCreate: async () => {},
      listOwnedClones: async () => [],
    },
  );
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/api/voice/providers/fake-clone/synthesize-reference',
      headers: { authorization: 'Bearer token' },
    });
    expect(response.statusCode).toBe(200);
    if (withLedger)
      expect(recordProviderCost).toHaveBeenCalledWith(
        expect.objectContaining({
          operation: 'synthesize',
          model: 'local-model',
          mediaUsage: { characters: 5 },
          cost: null,
        }),
        expect.objectContaining({ operationName: 'synthesize-reference' }),
      );
  } finally {
    await app.close();
  }
});
