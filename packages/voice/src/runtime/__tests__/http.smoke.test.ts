import { describe, expect, it } from 'vitest';
import { browserVoiceApp } from './http-fixtures.js';

describe('voice http smoke', () => {
  it('returns 401 without authentication', async () => {
    const app = browserVoiceApp('browserVoice', {
      authenticate: async () => null,
      providers: { livekit: { apiKey: 'livekit-key', apiSecret: 'livekit-secret' } },
    });
    const res = await app.inject({
      method: 'POST',
      url: '/api/voice/browserVoice/session',
    });

    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it('returns 403 when evaluateAccess denies minting', async () => {
    const app = browserVoiceApp('adminVoice', { access: { roles: ['admin'] } });
    const res = await app.inject({
      method: 'POST',
      url: '/api/voice/adminVoice/session',
      headers: { authorization: 'Bearer user-token' },
    });

    expect(res.statusCode).toBe(403);
    await app.close();
  });

  it('returns 200 with wsUrl and sessionToken but no provider secrets', async () => {
    const app = browserVoiceApp('allowedVoice', {
      providers: {
        livekit: { apiKey: 'super-secret-api-key', apiSecret: 'super-secret-api-secret' },
      },
    });
    const res = await app.inject({
      method: 'POST',
      url: '/api/voice/allowedVoice/session',
      headers: { authorization: 'Bearer user-token', host: 'example.test' },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json() as { wsUrl: string; sessionToken: string };
    expect(body.wsUrl).toBe('ws://example.test/api/voice/allowedVoice/stream');
    expect(typeof body.sessionToken).toBe('string');
    expect(JSON.stringify(body)).not.toContain('super-secret-api-key');
    expect(JSON.stringify(body)).not.toContain('super-secret-api-secret');
    expect(JSON.stringify(body)).not.toContain('voicePromptId');
    await app.close();
  });

  it('returns 400 when a livekit voice is bootstrapped through the websocket session route', async () => {
    const app = browserVoiceApp('livekitVoice', {
      transport: 'livekit',
      providers: {
        livekit: {
          url: 'wss://livekit.example.test',
          apiKey: 'livekit-key',
          apiSecret: 'livekit-secret',
        },
      },
    });
    const res = await app.inject({
      method: 'POST',
      url: '/api/voice/livekitVoice/session',
      headers: { authorization: 'Bearer user-token' },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: 'Voice does not use the websocket transport' });
    await app.close();
  });

  it('serves the health route for an authorized caller', async () => {
    const app = browserVoiceApp('healthyVoice');
    const res = await app.inject({
      method: 'GET',
      url: '/api/voice/healthyVoice/health',
      headers: { authorization: 'Bearer user-token' },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      ok: true,
      voiceName: 'healthyVoice',
      transport: 'websocket',
      providersValidated: true,
    });
    await app.close();
  });
});
