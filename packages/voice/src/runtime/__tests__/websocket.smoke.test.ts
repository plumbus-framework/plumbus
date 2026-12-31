import { afterEach, describe, expect, it } from 'vitest';
import { browserVoiceApp } from './http-fixtures.js';
import WebSocket from 'ws';
import { pcmSampleFrames } from '../../testing/index.js';
import type { VoiceEvent } from '../../types/event.js';

describe('voice websocket smoke', () => {
  const apps: ReturnType<typeof browserVoiceApp>[] = [];

  afterEach(async () => {
    while (apps.length > 0) {
      await apps.pop()?.close();
    }
  });

  async function startServer() {
    const app = browserVoiceApp('socketVoice', {
      authenticate: async (header) =>
        header === 'Bearer user-token'
          ? { userId: 'user-1', roles: ['user'], scopes: [], provider: 'test' }
          : null,
      providers: { 'web-speech': {}, 'browser-tts': {}, websocket: {} },
      websocketOriginAllowlist: ['https://voice.test'],
      reply: 'Hello back from the websocket runtime.',
    });
    apps.push(app);
    return app.listen({ host: '127.0.0.1', port: 0 });
  }

  it('accepts a valid session token and completes one websocket turn', async () => {
    const baseUrl = await startServer();
    const sessionRes = await fetch(`${baseUrl}/api/voice/socketVoice/session`, {
      method: 'POST',
      headers: { authorization: 'Bearer user-token' },
    });
    expect(sessionRes.status).toBe(200);
    const session = (await sessionRes.json()) as {
      wsUrl: string;
      sessionToken: string;
      sessionId: string;
    };

    const events: VoiceEvent[] = [];
    let binaryCount = 0;
    await new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(session.wsUrl, [`voice-session.${session.sessionToken}`], {
        origin: 'https://voice.test',
      });

      socket.once('open', () => {
        socket.send(pcmSampleFrames.silent16kMono);
        socket.send(JSON.stringify({ type: 'stt.final', text: 'hello voice', language: 'en' }));
        socket.send(JSON.stringify({ type: 'ptt.up', language: 'en' }));
      });

      socket.on('message', (data, isBinary) => {
        if (isBinary) {
          binaryCount += 1;
          return;
        }
        const event: VoiceEvent = JSON.parse(data.toString());
        events.push(event);
        if (event.type === 'turn.completed') {
          socket.close();
          resolve();
        }
      });

      socket.once('error', reject);
    });

    expect(events).toContainEqual(
      expect.objectContaining({ type: 'session.hello', sessionId: session.sessionId }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'turn.completed',
        sessionId: session.sessionId,
        responseText: 'Hello back from the websocket runtime.',
      }),
    );
    expect(binaryCount).toBe(0);
  });

  it('rejects an invalid websocket session token', async () => {
    const baseUrl = await startServer();
    const wsUrl = `${baseUrl.replace('http:', 'ws:')}/api/voice/socketVoice/stream`;
    const outcome = await new Promise<string>((resolve, reject) => {
      const socket = new WebSocket(wsUrl, ['voice-session.invalid-token'], {
        origin: 'https://voice.test',
      });

      socket.on('message', (data, isBinary) => {
        if (!isBinary) {
          resolve(data.toString());
          socket.close();
        }
      });
      socket.once('close', () => resolve('closed'));
      socket.once('error', reject);
    });

    expect(outcome === 'closed' || outcome.includes('voice.unauthorized')).toBe(true);
  });
});
