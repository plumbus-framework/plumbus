import { describe, expect, it } from 'vitest';
import { browserVoiceApp } from './http-fixtures.js';

describe('voice catalog smoke', () => {
  it('guards catalog routes behind the admin role', async () => {
    const app = browserVoiceApp('catalogVoice', {
      authenticate: async (header?: string) => {
        if (header === 'Bearer admin-token') {
          return { userId: 'admin-1', roles: ['admin'], scopes: [], provider: 'test' };
        }
        return { userId: 'user-1', roles: ['user'], scopes: [], provider: 'test' };
      },
    });
    const denied = await app.inject({
      method: 'GET',
      url: '/api/voice/catalog',
      headers: { authorization: 'Bearer user-token' },
    });
    expect(denied.statusCode).toBe(403);

    const allowed = await app.inject({
      method: 'GET',
      url: '/api/voice/catalog',
      headers: { authorization: 'Bearer admin-token' },
    });
    expect(allowed.statusCode).toBe(200);
    expect(JSON.stringify(allowed.json())).toContain('catalogVoice');

    const stacksDenied = await app.inject({
      method: 'GET',
      url: '/api/voice/stacks',
      headers: { authorization: 'Bearer user-token' },
    });
    expect(stacksDenied.statusCode).toBe(403);

    const stacksAllowed = await app.inject({
      method: 'GET',
      url: '/api/voice/stacks',
      headers: { authorization: 'Bearer admin-token' },
    });
    expect(stacksAllowed.statusCode).toBe(200);
    expect(JSON.stringify(stacksAllowed.json())).toContain('browser-dev');

    const optionsAllowed = await app.inject({
      method: 'GET',
      url: '/api/voice/catalog/tts/browser-tts/options',
      headers: { authorization: 'Bearer admin-token' },
    });
    expect(optionsAllowed.statusCode).toBe(200);

    await app.close();
  });
});
