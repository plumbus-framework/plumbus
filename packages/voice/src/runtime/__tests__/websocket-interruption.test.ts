import { createTestContext } from '@plumbus/core/testing';
import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { defineVoice } from '../../define/defineVoice.js';
import { createProviderRegistry } from '../../providers/registry.js';
import { createMockTTSProvider } from '../../testing/index.js';
import { registerVoiceRoutes } from '../http.js';

describe('WebSocket turn admission', () => {
  it.each([
    'pushToTalk',
    'continuous',
  ])('processes barge.in during a %s turn and cancels on close', async (mode) => {
    const app = Fastify();
    // injectWS sends a numeric version. ws expects a string, as on a real upgrade.
    app.addHook('onRequest', async (request) => {
      if (request.headers.upgrade) request.headers['sec-websocket-version'] = '13';
    });
    let voiceApp = app;
    app.addHook('onRegister', (scope) => {
      voiceApp = scope;
    });
    const signals: AbortSignal[] = [];
    const transcripts: string[] = [];
    const frames: string[] = [];
    const flush = vi.fn();
    let release: (() => void) | undefined;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const voice = defineVoice({
      name: 'interruptible',
      access: {},
      transport: { provider: 'websocket', mode },
      stt: { provider: 'web-speech' },
      tts: { provider: 'mock-tts' },
      brain: {
        async run(_ctx, args) {
          transcripts.push(args.transcript ?? '');
          return { text: 'A reply that can be interrupted.' };
        },
      },
    });
    const tts = createMockTTSProvider({
      async *synthesizeStream(_text, _params, signal) {
        if (signal) signals.push(signal);
        if (signals.length === 3) {
          await new Promise<void>((resolve) =>
            signal?.addEventListener('abort', () => resolve(), { once: true }),
          );
        } else await hold;
        yield new Uint8Array([1]);
      },
      flush,
    });
    const auth = { userId: 'user', roles: ['user'], scopes: [], provider: 'test' };
    registerVoiceRoutes(
      app,
      {
        db: null as never,
        authAdapter: { authenticate: async () => auth },
        createDependencies: () => createTestContext({ auth }),
      },
      [voice],
      {
        providers: { providers: { websocket: {}, 'web-speech': {}, 'mock-tts': {} } },
        registry: createProviderRegistry({ tts: { 'mock-tts': tts } }),
        sessionTokenSecret: 'voice-session-secret-for-tests-1234567890',
        websocketOriginAllowlist: ['https://voice.test'],
        externalBaseUrl: 'https://voice.test',
        sessionBudget: { maxSttCharacters: 1_000 },
      },
    );
    const session = await app.inject({
      method: 'POST',
      url: '/api/voice/interruptible/session',
      headers: { authorization: 'Bearer test' },
    });
    expect(session.statusCode).toBe(200);
    const socket = await voiceApp.injectWS(
      '/api/voice/interruptible/stream',
      {
        headers: {
          host: 'voice.test',
          origin: 'https://voice.test',
          'sec-websocket-protocol': `voice-session.${session.json().sessionToken}`,
        },
      },
      {
        onInit(ws) {
          ws.on('message', (data, binary) => {
            if (!binary) frames.push(JSON.parse(data.toString()).type);
          });
        },
      },
    );
    function speak(text: string) {
      socket.send(JSON.stringify({ type: 'stt.final', text }));
      if (mode === 'pushToTalk') socket.send(JSON.stringify({ type: 'ptt.up' }));
    }
    try {
      await vi.waitFor(() => expect(frames).toContain('session.hello'));
      speak('First utterance');
      await vi.waitFor(() => expect(signals).toHaveLength(1));
      socket.send(JSON.stringify({ type: 'barge.in' }));
      await vi.waitFor(() => expect(frames).toContain('turn.interrupted'));
      expect(signals[0]?.aborted).toBe(true);
      speak('Next utterance');
      release?.();
      await vi.waitFor(() => expect(frames).toContain('turn.completed'));
      expect(frames.filter((type) => type === 'turn.completed')).toHaveLength(1);
      expect(transcripts).toEqual(['First utterance', 'Next utterance']);
      speak('Interrupted by close');
      await vi.waitFor(() => expect(signals).toHaveLength(3));
      for (const peer of voiceApp.websocketServer.clients) peer.terminate();
      await vi.waitFor(() => expect(signals[2]?.aborted).toBe(true));
      expect(flush).toHaveBeenCalledOnce();
    } finally {
      release?.();
      socket.close();
      await app.close();
    }
  });
});
