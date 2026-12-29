import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { depsFromAuth } from './http-fixtures.js';
import { defineVoice } from '../../define/defineVoice.js';
import { registerVoiceRoutes } from '../http.js';

describe('voice HTTP request validation', () => {
  it('returns 400 for non-object token request bodies', async () => {
    const app = Fastify();
    const voice = defineVoice({
      name: 'assistant',
      access: { roles: ['user'] },
      transport: { provider: 'livekit', mode: 'continuous' },
      stt: { provider: 'soniox', languages: ['he'] },
      tts: { provider: 'deepdub', voiceId: 'voice-1' },
      brain: {
        async run() {
          return { text: 'ok' };
        },
      },
    });

    registerVoiceRoutes(
      app,
      {
        db: null as never,
        authAdapter: {
          authenticate: async () => ({
            userId: 'user-1',
            tenantId: 'tenant-1',
            roles: ['user'],
            scopes: [],
            provider: 'jwt',
          }),
        },
        createDependencies: depsFromAuth,
      },
      [voice],
      { providers: { providers: {} } },
    );

    await app.ready();
    const res = await app.inject({
      method: 'POST',
      url: '/api/voice/assistant/token',
      headers: { authorization: 'Bearer user-token' },
      payload: ['not', 'an', 'object'],
    });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: 'voice.invalid_request_body' });
    await app.close();
  });
});
