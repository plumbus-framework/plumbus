import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { Duplex } from 'node:stream';
import { ErrorCode, PlumbusError } from '@plumbus/core';
import { createProviderRegistry, createTTSProvider } from '@plumbus/voice';
import { resolveTtsWebSocketFactory } from '@plumbus/voice/provider-kit';
import { describe, expect, it, vi } from 'vitest';
import { MINIMAX_TTS_REGISTRATION } from '../minimax-tts.js';

function createHttpProvider(
  fetcher: ReturnType<typeof vi.fn>,
  credentialsOptions: Record<string, unknown> = {},
) {
  const registry = createProviderRegistry({
    tts: { minimax: MINIMAX_TTS_REGISTRATION },
  });
  return createTTSProvider({
    registry,
    providers: {
      providers: {
        minimax: {
          apiKey: 'minimax-key',
          baseUrl: 'https://api.minimax.test',
          options: { fetch: fetcher, streamingMode: 'http', ...credentialsOptions },
        },
      },
    },
    voiceSlice: {
      provider: 'minimax',
      model: 'speech-2.8-turbo',
      voiceId: 'voice-1',
      options: { streamingMode: 'http' },
    },
  });
}

describe('MiniMax TTS wire protocol', () => {
  it('merges partial parameters over the configured HTTP voice and rejects bad fields', async () => {
    const bodies: unknown[] = [];
    const fetch = vi.fn(async (_url: string, init: { body: string }) => {
      bodies.push(JSON.parse(init.body));
      return new Response('');
    });
    const provider = MINIMAX_TTS_REGISTRATION.create(
      { apiKey: 'test', options: { fetch } },
      { provider: 'minimax', model: 'speech-2.8-hd', voiceId: 'hd-voice', locale: 'he-IL' },
    );
    for (const params of [{}, { pitch: 4, voiceId: undefined }]) {
      for await (const _chunk of provider.synthesizeStream('Hello', params)) {
        // Drain the response.
      }
    }
    expect(bodies).toMatchObject(
      [0, 4].map((pitch) => ({
        model: 'speech-2.8-hd',
        language_boost: 'Hebrew',
        voice_setting: { voice_id: 'hd-voice', pitch, speed: 1, vol: 1 },
      })),
    );
    for (const params of [{ pitch: 'high' }, { voiceId: 123 }, { speed: NaN }]) {
      await expect(provider.synthesizeStream('Hello', params).next()).rejects.toMatchObject({
        code: ErrorCode.Validation,
      });
    }
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('streams audio over HTTP SSE', async () => {
    const fetcher = vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
      expect(url).toContain('/v1/t2a_v2');
      expect(init?.method).toBe('POST');
      const body = JSON.parse(init?.body ?? '{}') as { stream?: boolean; text?: string };
      expect(body.stream).toBe(true);
      expect(body.text).toBe('Shalom');

      const audioHex = Buffer.from([1, 2, 3, 4]).toString('hex');
      return {
        ok: true,
        status: 200,
        async text() {
          return '';
        },
        async json() {
          return {};
        },
        body: {
          async *[Symbol.asyncIterator]() {
            yield Buffer.from(
              `data: ${JSON.stringify({
                data: { audio: audioHex, status: 1 },
                base_resp: { status_code: 0, status_msg: 'success' },
              })}\n\n`,
            );
          },
        },
      };
    });

    const provider = createHttpProvider(fetcher);
    const chunks: Uint8Array[] = [];
    for await (const chunk of provider.synthesizeStream('Shalom', provider.mapDeliveryTone({}))) {
      chunks.push(chunk);
    }

    expect(fetcher).toHaveBeenCalled();
    expect(chunks.length).toBeGreaterThan(0);
  });

  it('plays only status=1 audio and prefers usage_characters from status=2', async () => {
    const playableHex = Buffer.from([1, 2, 3, 4]).toString('hex');
    const aggregatedHex = Buffer.from([9, 9, 9, 9]).toString('hex');
    const fetcher = vi.fn(async () => ({
      ok: true,
      status: 200,
      async text() {
        return '';
      },
      async json() {
        return {};
      },
      body: {
        async *[Symbol.asyncIterator]() {
          yield Buffer.from(
            `data: ${JSON.stringify({
              data: { audio: playableHex, status: 1 },
              base_resp: { status_code: 0 },
            })}\n\n`,
          );
          yield Buffer.from(
            `data: ${JSON.stringify({
              data: { audio: aggregatedHex, status: 2 },
              extra_info: { usage_characters: 42 },
              base_resp: { status_code: 0 },
            })}\n\n`,
          );
        },
      },
    }));

    const provider = createHttpProvider(fetcher);
    const chunks: Uint8Array[] = [];
    for await (const chunk of provider.synthesizeStream('Shalom', provider.mapDeliveryTone({}))) {
      chunks.push(chunk);
    }

    expect(Buffer.concat(chunks)).toEqual(Buffer.from([1, 2, 3, 4]));
    expect(provider.usage()).toEqual([
      expect.objectContaining({ quantity: 42, unit: 'characters' }),
    ]);
  });

  it('appends GroupId to the HTTP request URL when configured', async () => {
    const fetcher = vi.fn(async (url: string) => {
      expect(url).toBe('https://api.minimax.test/v1/t2a_v2?GroupId=group-123');
      return {
        ok: true,
        status: 200,
        async text() {
          return '';
        },
        async json() {
          return {};
        },
        body: {
          async *[Symbol.asyncIterator]() {},
        },
      };
    });

    const provider = createHttpProvider(fetcher, { groupId: 'group-123' });
    for await (const _chunk of provider.synthesizeStream('hi', provider.mapDeliveryTone({}))) {
      // drain
    }
    expect(fetcher).toHaveBeenCalled();
  });

  it('ignores incomplete trailing SSE frames without a blank-line terminator', async () => {
    const audioHex = Buffer.from([9, 8, 7, 6]).toString('hex');
    const fetcher = vi.fn(async () => ({
      ok: true,
      status: 200,
      async text() {
        return '';
      },
      async json() {
        return {};
      },
      body: {
        async *[Symbol.asyncIterator]() {
          // Spec-compliant SSE requires a blank line; eventsource-parser drops incomplete events.
          yield Buffer.from(`data: ${JSON.stringify({ data: { audio: audioHex, status: 1 } })}`);
        },
      },
    }));

    const provider = createHttpProvider(fetcher);
    const chunks: Uint8Array[] = [];
    for await (const chunk of provider.synthesizeStream('Shalom', provider.mapDeliveryTone({}))) {
      chunks.push(chunk);
    }

    expect(chunks).toEqual([]);
  });

  it('throws when HTTP SSE reports a non-zero base_resp.status_code', async () => {
    const fetcher = vi.fn(async () => ({
      ok: true,
      status: 200,
      async text() {
        return '';
      },
      async json() {
        return {};
      },
      body: {
        async *[Symbol.asyncIterator]() {
          yield Buffer.from(
            `data: ${JSON.stringify({
              data: { audio: '', status: 1 },
              base_resp: { status_code: 1004, status_msg: 'rate limited' },
              trace_id: 'trace-abc',
            })}\n\n`,
          );
        },
      },
    }));

    const provider = createHttpProvider(fetcher);
    await expect(async () => {
      for await (const _chunk of provider.synthesizeStream(
        'Shalom',
        provider.mapDeliveryTone({}),
      )) {
        // drain
      }
    }).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof PlumbusError &&
        error.code === ErrorCode.Unauthorized &&
        error.metadata?.statusCode === 1004 &&
        error.metadata?.category === 'auth' &&
        error.metadata?.traceId === 'trace-abc',
    );
  });

  it('maps rate-limit status codes with category metadata', async () => {
    const fetcher = vi.fn(async () => ({
      ok: true,
      status: 200,
      async text() {
        return '';
      },
      async json() {
        return {};
      },
      body: {
        async *[Symbol.asyncIterator]() {
          yield Buffer.from(
            `data: ${JSON.stringify({
              data: { audio: '', status: 1 },
              base_resp: { status_code: 1002, status_msg: 'rate limited' },
            })}\n\n`,
          );
        },
      },
    }));

    const provider = createHttpProvider(fetcher);
    await expect(async () => {
      for await (const _chunk of provider.synthesizeStream(
        'Shalom',
        provider.mapDeliveryTone({}),
      )) {
        // drain
      }
    }).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof PlumbusError &&
        error.code === ErrorCode.Internal &&
        error.metadata?.statusCode === 1002 &&
        error.metadata?.category === 'rateLimit',
    );
  });

  it('reuses a persistent WebSocket across matching sentences and sends task_finish on flush', async () => {
    const sent: string[] = [];
    const closedSockets: number[] = [];
    let socketCounter = 0;
    const webSocketFactory = vi.fn((url: string) => {
      expect(url).toBe('wss://api.minimax.test/ws/v1/t2a_v2?GroupId=group-ws');
      const id = ++socketCounter;
      const listeners = new Map<string, Array<(data?: unknown) => void>>();
      const socket = {
        send(data: string) {
          sent.push(data);
          const payload = JSON.parse(data) as { event?: string };
          if (payload.event === 'task_start') {
            queueMicrotask(() =>
              listeners.get('message')?.forEach((fn) => {
                fn(
                  JSON.stringify({
                    event: 'task_started',
                    base_resp: { status_code: 0, status_msg: 'success' },
                  }),
                );
              }),
            );
          }
          if (payload.event === 'task_continue') {
            const audioHex = Buffer.from([5, 6, 7, 8]).toString('hex');
            queueMicrotask(() =>
              listeners.get('message')?.forEach((fn) => {
                fn(
                  JSON.stringify({
                    event: 'task_continued',
                    data: { audio: audioHex },
                    is_final: true,
                    extra_info: { usage_characters: 11 },
                    base_resp: { status_code: 0, status_msg: 'success' },
                  }),
                );
              }),
            );
          }
        },
        close() {
          closedSockets.push(id);
          for (const fn of listeners.get('close') ?? []) {
            fn();
          }
        },
        on(event: string, listener: (data?: unknown) => void) {
          const bucket = listeners.get(event) ?? [];
          bucket.push(listener);
          listeners.set(event, bucket);
          if (event === 'open') {
            queueMicrotask(() => listener());
          }
          if (event === 'message' && sent.length === 0) {
            queueMicrotask(() =>
              listener(
                JSON.stringify({
                  event: 'connected_success',
                  base_resp: { status_code: 0, status_msg: 'success' },
                }),
              ),
            );
          }
        },
      };
      return socket;
    });

    const registry = createProviderRegistry({
      tts: { minimax: MINIMAX_TTS_REGISTRATION },
    });
    const provider = createTTSProvider({
      registry,
      providers: {
        providers: {
          minimax: {
            apiKey: 'minimax-key',
            baseUrl: 'https://api.minimax.test',
            options: { webSocketFactory, groupId: 'group-ws' },
          },
        },
      },
      voiceSlice: {
        provider: 'minimax',
        model: 'speech-2.8-hd',
        voiceId: 'voice-1',
        options: { streamingMode: 'websocket' },
      },
    });

    const tone = { pitch: -3 };
    const chunks1: Uint8Array[] = [];
    for await (const chunk of provider.synthesizeStream('Shalom', tone)) {
      chunks1.push(chunk);
    }

    const chunks2: Uint8Array[] = [];
    for await (const chunk of provider.synthesizeStream('Olam', tone)) {
      chunks2.push(chunk);
    }

    expect(JSON.parse(sent[0] ?? '{}')).toMatchObject({
      event: 'task_start',
      model: 'speech-2.8-hd',
      voice_setting: { voice_id: 'voice-1', pitch: -3, speed: 1, vol: 1 },
    });
    // Reused one persistent socket and one task_start across both sentences.
    expect(webSocketFactory).toHaveBeenCalledTimes(1);
    expect(sent.filter((message) => message.includes('"task_start"'))).toHaveLength(1);
    expect(sent.filter((message) => message.includes('"task_continue"'))).toHaveLength(2);
    expect(sent.some((message) => message.includes('"task_finish"'))).toBe(false);
    expect(chunks1.length).toBeGreaterThan(0);
    expect(chunks2.length).toBeGreaterThan(0);
    expect(provider.usage()).toEqual([
      expect.objectContaining({ quantity: 22, unit: 'characters' }),
    ]);

    await provider.flush?.();
    expect(sent.some((message) => message.includes('"task_finish"'))).toBe(true);
    expect(closedSockets).toEqual([1]);
  });

  it('closes cached WebSocket on parameter change and idle timeout, and cleans up timers on close', async () => {
    vi.useFakeTimers();
    try {
      const sentBySocket: string[][] = [];
      const closed: number[] = [];
      const webSocketFactory = vi.fn(() => {
        const idx = sentBySocket.length;
        const sent: string[] = [];
        sentBySocket.push(sent);
        const listeners = new Map<string, Array<(data?: unknown) => void>>();
        return {
          send(data: string) {
            sent.push(data);
            const payload = JSON.parse(data) as { event?: string };
            if (payload.event === 'task_start') {
              queueMicrotask(() => {
                for (const fn of listeners.get('message') ?? []) {
                  fn(JSON.stringify({ event: 'task_started', base_resp: { status_code: 0 } }));
                }
              });
            } else if (payload.event === 'task_continue') {
              queueMicrotask(() => {
                for (const fn of listeners.get('message') ?? []) {
                  fn(
                    JSON.stringify({
                      event: 'task_continued',
                      data: { audio: '0102' },
                      is_final: true,
                      base_resp: { status_code: 0 },
                    }),
                  );
                }
              });
            }
          },
          close() {
            closed.push(idx);
            for (const fn of listeners.get('close') ?? []) {
              fn();
            }
          },
          on(event: string, listener: (data?: unknown) => void) {
            const bucket = listeners.get(event) ?? [];
            bucket.push(listener);
            listeners.set(event, bucket);
            if (event === 'open') queueMicrotask(() => listener());
            if (event === 'message' && sent.length === 0) {
              queueMicrotask(() =>
                listener(
                  JSON.stringify({ event: 'connected_success', base_resp: { status_code: 0 } }),
                ),
              );
            }
          },
        };
      });

      const registry = createProviderRegistry({ tts: { minimax: MINIMAX_TTS_REGISTRATION } });
      const provider = createTTSProvider({
        registry,
        providers: {
          providers: {
            minimax: {
              apiKey: 'minimax-key',
              baseUrl: 'https://api.minimax.test',
              options: { webSocketFactory, idleTimeoutMs: 500 },
            },
          },
        },
        voiceSlice: {
          provider: 'minimax',
          model: 'speech-2.8-turbo',
          voiceId: 'voice-1',
          options: { streamingMode: 'websocket' },
        },
      });

      // Sentence 1 opens socket #0.
      for await (const _chunk of provider.synthesizeStream(
        'first',
        provider.mapDeliveryTone({ pace: 'normal' }),
      )) {
        // drain
      }
      expect(webSocketFactory).toHaveBeenCalledTimes(1);
      expect(closed).toEqual([]);

      // Parameter change closes socket #0 and opens socket #1.
      for await (const _chunk of provider.synthesizeStream(
        'second',
        provider.mapDeliveryTone({ pace: 'fast' }),
      )) {
        // drain
      }
      expect(webSocketFactory).toHaveBeenCalledTimes(2);
      expect(closed).toEqual([0]);
      expect(sentBySocket[0]?.some((m) => m.includes('"task_finish"'))).toBe(true);

      // Advancing past idleTimeoutMs closes socket #1 automatically.
      vi.advanceTimersByTime(499);
      expect(closed).toEqual([0]);
      vi.advanceTimersByTime(1);
      expect(closed).toEqual([0, 1]);
      expect(sentBySocket[1]?.some((m) => m.includes('"task_finish"'))).toBe(true);

      // Next call transparently opens socket #2; explicit close/dispose tears it down.
      for await (const _chunk of provider.synthesizeStream(
        'third',
        provider.mapDeliveryTone({ pace: 'fast' }),
      )) {
        // drain
      }
      expect(webSocketFactory).toHaveBeenCalledTimes(3);
      (provider as unknown as { dispose?: () => void }).dispose?.();
      expect(closed).toEqual([0, 1, 2]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reconnects transparently on stale cached socket and recovers after mid-stream drop', async () => {
    let socketIndex = 0;
    const webSocketFactory = vi.fn(() => {
      const id = ++socketIndex;
      const listeners = new Map<string, Array<(data?: unknown) => void>>();
      let continueCount = 0;
      const emit = (event: string, data?: unknown) => {
        for (const fn of [...(listeners.get(event) ?? [])]) {
          fn(data);
        }
      };
      return {
        send(data: string) {
          const payload = JSON.parse(data) as { event?: string };
          if (payload.event === 'task_start') {
            queueMicrotask(() =>
              emit(
                'message',
                JSON.stringify({ event: 'task_started', base_resp: { status_code: 0 } }),
              ),
            );
          } else if (payload.event === 'task_continue') {
            continueCount += 1;
            if (id === 1 && continueCount === 2) {
              // Stale cached socket drops before emitting any audio -> must transparently retry on socket #2.
              queueMicrotask(() => emit('close'));
              return;
            }
            if (id === 2 && continueCount === 2) {
              // Mid-stream drop AFTER yielding audio -> must error without hanging and discard socket #2.
              queueMicrotask(() => {
                emit(
                  'message',
                  JSON.stringify({
                    event: 'task_continued',
                    data: { audio: '0a0b' },
                    is_final: false,
                    base_resp: { status_code: 0 },
                  }),
                );
                queueMicrotask(() => emit('close'));
              });
              return;
            }
            queueMicrotask(() =>
              emit(
                'message',
                JSON.stringify({
                  event: 'task_continued',
                  data: { audio: '0102' },
                  is_final: true,
                  base_resp: { status_code: 0 },
                }),
              ),
            );
          }
        },
        close() {
          emit('close');
        },
        on(event: string, listener: (data?: unknown) => void) {
          const bucket = listeners.get(event) ?? [];
          bucket.push(listener);
          listeners.set(event, bucket);
          if (event === 'open') queueMicrotask(() => listener());
          if (event === 'message' && continueCount === 0) {
            queueMicrotask(() =>
              listener(
                JSON.stringify({ event: 'connected_success', base_resp: { status_code: 0 } }),
              ),
            );
          }
        },
      };
    });

    const registry = createProviderRegistry({ tts: { minimax: MINIMAX_TTS_REGISTRATION } });
    const provider = createTTSProvider({
      registry,
      providers: {
        providers: {
          minimax: {
            apiKey: 'minimax-key',
            baseUrl: 'https://api.minimax.test',
            options: { webSocketFactory },
          },
        },
      },
      voiceSlice: {
        provider: 'minimax',
        model: 'speech-2.8-turbo',
        voiceId: 'voice-1',
        options: { streamingMode: 'websocket' },
      },
    });

    const tone = provider.mapDeliveryTone({});
    // Call 1 opens socket #1 and caches it.
    const c1: Uint8Array[] = [];
    for await (const chunk of provider.synthesizeStream('one', tone)) c1.push(chunk);
    expect(c1).toHaveLength(1);
    expect(webSocketFactory).toHaveBeenCalledTimes(1);

    // Call 2 hits stale drop on socket #1 before audio -> transparently reconnects on socket #2!
    const c2: Uint8Array[] = [];
    for await (const chunk of provider.synthesizeStream('two', tone)) c2.push(chunk);
    expect(c2).toHaveLength(1);
    expect(webSocketFactory).toHaveBeenCalledTimes(2);

    // Call 3 reuses socket #2, drops mid-stream after chunk 1 -> throws cleanly without hanging.
    const c3: Uint8Array[] = [];
    await expect(async () => {
      for await (const chunk of provider.synthesizeStream('three', tone)) c3.push(chunk);
    }).rejects.toThrow(/closed unexpectedly/i);
    expect(c3).toHaveLength(1);

    // Call 4 opens fresh socket #3 and succeeds cleanly.
    const c4: Uint8Array[] = [];
    for await (const chunk of provider.synthesizeStream('four', tone)) c4.push(chunk);
    expect(c4).toHaveLength(1);
    expect(webSocketFactory).toHaveBeenCalledTimes(3);

    await provider.flush?.();
  });

  it('closes in-flight WebSocket immediately on AbortSignal and does not reuse aborted sockets', async () => {
    const closeSpy = vi.fn();
    const webSocketFactory = vi.fn(() => {
      const listeners = new Map<string, Array<(data?: unknown) => void>>();
      const emit = (event: string, data?: unknown) => {
        for (const fn of [...(listeners.get(event) ?? [])]) fn(data);
      };
      return {
        send(data: string) {
          const payload = JSON.parse(data) as { event?: string };
          if (payload.event === 'task_start') {
            queueMicrotask(() =>
              emit(
                'message',
                JSON.stringify({ event: 'task_started', base_resp: { status_code: 0 } }),
              ),
            );
          } else if (payload.event === 'task_continue') {
            // Emit first non-final chunk and wait (simulating ongoing synthesis).
            queueMicrotask(() =>
              emit(
                'message',
                JSON.stringify({
                  event: 'task_continued',
                  data: { audio: '0102' },
                  is_final: false,
                  base_resp: { status_code: 0 },
                }),
              ),
            );
          }
        },
        close() {
          closeSpy();
          emit('close');
        },
        on(event: string, listener: (data?: unknown) => void) {
          const bucket = listeners.get(event) ?? [];
          bucket.push(listener);
          listeners.set(event, bucket);
          if (event === 'open') queueMicrotask(() => listener());
          if (event === 'message') {
            queueMicrotask(() =>
              listener(
                JSON.stringify({ event: 'connected_success', base_resp: { status_code: 0 } }),
              ),
            );
          }
        },
      };
    });

    const registry = createProviderRegistry({ tts: { minimax: MINIMAX_TTS_REGISTRATION } });
    const provider = createTTSProvider({
      registry,
      providers: {
        providers: {
          minimax: {
            apiKey: 'minimax-key',
            baseUrl: 'https://api.minimax.test',
            options: { webSocketFactory },
          },
        },
      },
      voiceSlice: {
        provider: 'minimax',
        model: 'speech-2.8-turbo',
        voiceId: 'voice-1',
        options: { streamingMode: 'websocket' },
      },
    });

    const ac = new AbortController();
    const chunks: Uint8Array[] = [];
    for await (const chunk of provider.synthesizeStream(
      'long sentence',
      provider.mapDeliveryTone({}),
      ac.signal,
    )) {
      chunks.push(chunk);
      ac.abort();
    }

    expect(chunks).toHaveLength(1);
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it('throws on WebSocket task_failed / non-zero base_resp', async () => {
    const webSocketFactory = vi.fn((_url: string) => {
      const listeners = new Map<string, Array<(data?: unknown) => void>>();
      return {
        send() {},
        close() {},
        on(event: string, listener: (data?: unknown) => void) {
          const bucket = listeners.get(event) ?? [];
          bucket.push(listener);
          listeners.set(event, bucket);
          if (event === 'open') {
            queueMicrotask(() => listener());
          }
          if (event === 'message') {
            queueMicrotask(() =>
              listener(
                JSON.stringify({
                  event: 'task_failed',
                  base_resp: { status_code: 1004, status_msg: 'rate limited' },
                  trace_id: 'ws-trace',
                }),
              ),
            );
          }
        },
      };
    });

    const registry = createProviderRegistry({
      tts: { minimax: MINIMAX_TTS_REGISTRATION },
    });
    const provider = createTTSProvider({
      registry,
      providers: {
        providers: {
          minimax: {
            apiKey: 'minimax-key',
            baseUrl: 'https://api.minimax.test',
            options: { webSocketFactory },
          },
        },
      },
      voiceSlice: {
        provider: 'minimax',
        model: 'speech-2.8-turbo',
        voiceId: 'voice-1',
        options: { streamingMode: 'websocket' },
      },
    });

    await expect(async () => {
      for await (const _chunk of provider.synthesizeStream(
        'Shalom',
        provider.mapDeliveryTone({}),
      )) {
        // drain
      }
    }).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof PlumbusError &&
        error.code === ErrorCode.Unauthorized &&
        error.metadata?.statusCode === 1004 &&
        error.metadata?.category === 'auth' &&
        error.metadata?.traceId === 'ws-trace',
    );
  });

  it('forwards AbortSignal and cancels HTTP stream reader immediately on barge-in without draining', async () => {
    const cancelSpy = vi.fn();
    let capturedSignal: AbortSignal | undefined;
    const fetchMock = vi.fn(async (_url: string, init?: { signal?: AbortSignal }) => {
      capturedSignal = init?.signal;
      let sent = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          sent += 1;
          controller.enqueue(
            new TextEncoder().encode(
              `data: ${JSON.stringify({ data: { audio: '0102', status: 1 }, base_resp: { status_code: 0 } })}\n\n`,
            ),
          );
          if (sent > 100) controller.close();
        },
        cancel: cancelSpy,
      });
      return {
        ok: true,
        status: 200,
        body,
        text: async () => '',
        json: async () => ({}),
      };
    });

    const registry = createProviderRegistry({
      tts: { minimax: MINIMAX_TTS_REGISTRATION },
    });
    const provider = createTTSProvider({
      registry,
      providers: {
        providers: {
          minimax: {
            apiKey: 'minimax-key',
            baseUrl: 'https://api.minimax.test',
            options: { fetch: fetchMock },
          },
        },
      },
      voiceSlice: {
        provider: 'minimax',
        model: 'speech-2.8-turbo',
        voiceId: 'voice-1',
      },
    });

    const abortController = new AbortController();
    const chunks: Uint8Array[] = [];
    for await (const chunk of provider.synthesizeStream(
      'Long utterance',
      provider.mapDeliveryTone({}),
      abortController.signal,
    )) {
      chunks.push(chunk);
      abortController.abort();
      break;
    }

    expect(chunks).toHaveLength(1);
    expect(capturedSignal).toBe(abortController.signal);
    expect(cancelSpy).toHaveBeenCalledTimes(1);
  });

  it('opts into maxConcurrentSynthesis=2 only for websocket streamingMode and keeps http serial', () => {
    const registry = createProviderRegistry({
      tts: { minimax: MINIMAX_TTS_REGISTRATION },
    });
    const wsProvider = createTTSProvider({
      registry,
      providers: { providers: { minimax: { apiKey: 'minimax-key' } } },
      voiceSlice: {
        provider: 'minimax',
        model: 'speech-2.8-turbo',
        voiceId: 'voice-1',
        options: { streamingMode: 'websocket' },
      },
    });
    const httpProvider = createTTSProvider({
      registry,
      providers: { providers: { minimax: { apiKey: 'minimax-key' } } },
      voiceSlice: {
        provider: 'minimax',
        model: 'speech-2.8-turbo',
        voiceId: 'voice-1',
        options: { streamingMode: 'http' },
      },
    });

    expect(wsProvider.maxConcurrentSynthesis).toBe(2);
    expect(wsProvider.capabilities.maxConcurrentSynthesis).toBe(2);
    expect(httpProvider.maxConcurrentSynthesis).toBe(1);
    expect(httpProvider.capabilities.maxConcurrentSynthesis).toBeUndefined();
  });

  it('handles MiniMax eventless audio/is_final WebSocket responses and reuses the pooled socket', async () => {
    const audioHex1 = Buffer.from([1, 2, 3, 4]).toString('hex');
    const audioHex2 = Buffer.from([5, 6, 7, 8]).toString('hex');
    const webSocketFactory = vi.fn(() => {
      const listeners = new Map<string, Array<(data?: unknown) => void>>();
      const emit = (event: string, data?: unknown) => {
        for (const fn of [...(listeners.get(event) ?? [])]) fn(data);
      };
      return {
        send(data: string) {
          const payload = JSON.parse(data) as { event?: string };
          if (payload.event === 'task_start') {
            queueMicrotask(() =>
              emit(
                'message',
                JSON.stringify({ event: 'task_started', base_resp: { status_code: 0 } }),
              ),
            );
          } else if (payload.event === 'task_continue') {
            queueMicrotask(() => {
              // Documented eventless response frames (no `event` property)
              emit(
                'message',
                JSON.stringify({
                  data: { audio: audioHex1 },
                  is_final: false,
                  base_resp: { status_code: 0 },
                }),
              );
              emit(
                'message',
                JSON.stringify({
                  data: { audio: audioHex2 },
                  is_final: true,
                  extra_info: { usage_characters: 15 },
                  base_resp: { status_code: 0 },
                }),
              );
            });
          }
        },
        close() {
          emit('close');
        },
        on(event: string, listener: (data?: unknown) => void) {
          const bucket = listeners.get(event) ?? [];
          bucket.push(listener);
          listeners.set(event, bucket);
          if (event === 'open') queueMicrotask(() => listener());
          if (event === 'message') {
            queueMicrotask(() =>
              listener(
                JSON.stringify({ event: 'connected_success', base_resp: { status_code: 0 } }),
              ),
            );
          }
        },
      };
    });

    const registry = createProviderRegistry({ tts: { minimax: MINIMAX_TTS_REGISTRATION } });
    const provider = createTTSProvider({
      registry,
      providers: {
        providers: {
          minimax: {
            apiKey: 'minimax-key',
            baseUrl: 'https://api.minimax.test',
            options: { webSocketFactory },
          },
        },
      },
      voiceSlice: {
        provider: 'minimax',
        model: 'speech-2.8-turbo',
        voiceId: 'voice-1',
        options: { streamingMode: 'websocket' },
      },
    });

    const tone = provider.mapDeliveryTone({});
    const firstChunks: Uint8Array[] = [];
    for await (const chunk of provider.synthesizeStream('Hello', tone)) {
      firstChunks.push(chunk);
    }
    const secondChunks: Uint8Array[] = [];
    for await (const chunk of provider.synthesizeStream('World', tone)) {
      secondChunks.push(chunk);
    }

    expect(Buffer.concat(firstChunks)).toEqual(Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]));
    expect(Buffer.concat(secondChunks)).toEqual(Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]));
    expect(webSocketFactory).toHaveBeenCalledTimes(1);
    expect(provider.usage()).toEqual([
      expect.objectContaining({ quantity: 30, unit: 'characters' }),
    ]);

    await provider.flush?.();
  });

  it('rejects cleanly when a MiniMax WebSocket goes silent during synthesis or connect, and closes idle sockets before 120s', async () => {
    vi.useFakeTimers();
    try {
      const closedSockets: number[] = [];
      let socketIdx = 0;

      // 1) Stalled synthesis response after task_continue
      const stalledResponseFactory = vi.fn(() => {
        const id = ++socketIdx;
        const listeners = new Map<string, Array<(data?: unknown) => void>>();
        const emit = (event: string, data?: unknown) => {
          for (const fn of [...(listeners.get(event) ?? [])]) fn(data);
        };
        return {
          send(data: string) {
            const payload = JSON.parse(data) as { event?: string };
            if (payload.event === 'task_start') {
              queueMicrotask(() =>
                emit(
                  'message',
                  JSON.stringify({ event: 'task_started', base_resp: { status_code: 0 } }),
                ),
              );
            }
            // Deliberately emit nothing for task_continue (silent/stalled socket).
          },
          close() {
            closedSockets.push(id);
            emit('close');
          },
          on(event: string, listener: (data?: unknown) => void) {
            const bucket = listeners.get(event) ?? [];
            bucket.push(listener);
            listeners.set(event, bucket);
            if (event === 'open') queueMicrotask(() => listener());
            if (event === 'message') {
              queueMicrotask(() =>
                listener(
                  JSON.stringify({ event: 'connected_success', base_resp: { status_code: 0 } }),
                ),
              );
            }
          },
        };
      });

      const registry = createProviderRegistry({ tts: { minimax: MINIMAX_TTS_REGISTRATION } });
      const stalledProvider = createTTSProvider({
        registry,
        providers: {
          providers: {
            minimax: {
              apiKey: 'minimax-key',
              baseUrl: 'https://api.minimax.test',
              options: {
                webSocketFactory: stalledResponseFactory,
                responseTimeoutMs: 250,
              },
            },
          },
        },
        voiceSlice: {
          provider: 'minimax',
          model: 'speech-2.8-turbo',
          voiceId: 'voice-1',
          options: { streamingMode: 'websocket' },
        },
      });

      const runStalled = (async () => {
        for await (const _chunk of stalledProvider.synthesizeStream(
          'silent',
          stalledProvider.mapDeliveryTone({}),
        )) {
          // drain
        }
      })();
      const assertion = expect(runStalled).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof PlumbusError &&
          error.code === ErrorCode.Internal &&
          error.metadata?.category === 'timeout',
      );
      await vi.advanceTimersByTimeAsync(250);
      await assertion;
      expect(closedSockets).toEqual([1]);
      expect(vi.getTimerCount()).toBe(0);

      // 2) Default idle pool timeout closes socket at 90_000 ms (< 120s server close)
      const idleClosed: number[] = [];
      const idleFactory = vi.fn(() => {
        const listeners = new Map<string, Array<(data?: unknown) => void>>();
        const emit = (event: string, data?: unknown) => {
          for (const fn of [...(listeners.get(event) ?? [])]) fn(data);
        };
        return {
          send(data: string) {
            const payload = JSON.parse(data) as { event?: string };
            if (payload.event === 'task_start') {
              queueMicrotask(() =>
                emit(
                  'message',
                  JSON.stringify({ event: 'task_started', base_resp: { status_code: 0 } }),
                ),
              );
            } else if (payload.event === 'task_continue') {
              queueMicrotask(() =>
                emit(
                  'message',
                  JSON.stringify({
                    event: 'task_continued',
                    data: { audio: '0102' },
                    is_final: true,
                    base_resp: { status_code: 0 },
                  }),
                ),
              );
            }
          },
          close() {
            idleClosed.push(1);
            emit('close');
          },
          on(event: string, listener: (data?: unknown) => void) {
            const bucket = listeners.get(event) ?? [];
            bucket.push(listener);
            listeners.set(event, bucket);
            if (event === 'open') queueMicrotask(() => listener());
            if (event === 'message') {
              queueMicrotask(() =>
                listener(
                  JSON.stringify({ event: 'connected_success', base_resp: { status_code: 0 } }),
                ),
              );
            }
          },
        };
      });

      const idleProvider = createTTSProvider({
        registry,
        providers: {
          providers: {
            minimax: {
              apiKey: 'minimax-key',
              baseUrl: 'https://api.minimax.test',
              options: { webSocketFactory: idleFactory },
            },
          },
        },
        voiceSlice: {
          provider: 'minimax',
          model: 'speech-2.8-turbo',
          voiceId: 'voice-1',
          options: { streamingMode: 'websocket' },
        },
      });

      for await (const _chunk of idleProvider.synthesizeStream(
        'quick',
        idleProvider.mapDeliveryTone({}),
      )) {
        // drain
      }
      await vi.advanceTimersByTimeAsync(89_999);
      expect(idleClosed).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(idleClosed).toEqual([1]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('snapshots apiKey at construction so mutating config.apiKey afterwards does not drift auth headers', async () => {
    const seenWsAuth: string[] = [];
    const seenHttpAuth: string[] = [];
    const webSocketFactory = vi.fn((_url: string, opts?: { headers?: Record<string, string> }) => {
      seenWsAuth.push(opts?.headers?.Authorization ?? '');
      const listeners = new Map<string, Array<(data?: unknown) => void>>();
      const emit = (event: string, data?: unknown) => {
        for (const fn of [...(listeners.get(event) ?? [])]) fn(data);
      };
      return {
        send(data: string) {
          const payload = JSON.parse(data) as { event?: string };
          if (payload.event === 'task_start') {
            queueMicrotask(() =>
              emit(
                'message',
                JSON.stringify({ event: 'task_started', base_resp: { status_code: 0 } }),
              ),
            );
          } else if (payload.event === 'task_continue') {
            queueMicrotask(() =>
              emit(
                'message',
                JSON.stringify({
                  event: 'task_continued',
                  data: { audio: '0102' },
                  is_final: true,
                  base_resp: { status_code: 0 },
                }),
              ),
            );
          }
        },
        close() {
          emit('close');
        },
        on(event: string, listener: (data?: unknown) => void) {
          const bucket = listeners.get(event) ?? [];
          bucket.push(listener);
          listeners.set(event, bucket);
          if (event === 'open') queueMicrotask(() => listener());
          if (event === 'message') {
            queueMicrotask(() =>
              listener(
                JSON.stringify({ event: 'connected_success', base_resp: { status_code: 0 } }),
              ),
            );
          }
        },
      };
    });

    const fetchMock = vi.fn(async (_url: string, init?: { headers?: Record<string, string> }) => {
      seenHttpAuth.push(init?.headers?.Authorization ?? '');
      return {
        ok: true,
        status: 200,
        async text() {
          return '';
        },
        async json() {
          return {};
        },
        body: {
          async *[Symbol.asyncIterator]() {
            yield Buffer.from(
              `data: ${JSON.stringify({ data: { audio: '0102', status: 1 }, base_resp: { status_code: 0 } })}\n\n`,
            );
          },
        },
      };
    });

    const mutableWsCreds = {
      apiKey: 'initial-ws-secret',
      baseUrl: 'https://api.minimax.test',
      options: { webSocketFactory, idleTimeoutMs: 0 },
    };
    const mutableHttpCreds = {
      apiKey: 'initial-http-secret',
      baseUrl: 'https://api.minimax.test',
      options: { fetch: fetchMock },
    };

    const registry = createProviderRegistry({ tts: { minimax: MINIMAX_TTS_REGISTRATION } });
    const wsProvider = createTTSProvider({
      registry,
      providers: { providers: { minimax: mutableWsCreds } },
      voiceSlice: {
        provider: 'minimax',
        model: 'speech-2.8-turbo',
        voiceId: 'voice-1',
        options: { streamingMode: 'websocket' },
      },
    });
    const httpProvider = createTTSProvider({
      registry,
      providers: { providers: { minimax: mutableHttpCreds } },
      voiceSlice: {
        provider: 'minimax',
        model: 'speech-2.8-turbo',
        voiceId: 'voice-1',
        options: { streamingMode: 'http' },
      },
    });

    // Mutate caller credential objects after construction.
    mutableWsCreds.apiKey = 'mutated-ws-secret';
    mutableHttpCreds.apiKey = 'mutated-http-secret';

    for await (const _chunk of wsProvider.synthesizeStream('one', wsProvider.mapDeliveryTone({}))) {
      // drain
    }
    for await (const _chunk of wsProvider.synthesizeStream('two', wsProvider.mapDeliveryTone({}))) {
      // drain
    }
    for await (const _chunk of httpProvider.synthesizeStream(
      'three',
      httpProvider.mapDeliveryTone({}),
    )) {
      // drain
    }

    expect(seenWsAuth).toEqual(['Bearer initial-ws-secret', 'Bearer initial-ws-secret']);
    expect(seenHttpAuth).toEqual(['Bearer initial-http-secret']);
  });

  it('evicts remaining dead pooled sockets on retry and opens a fresh socket when two pooled sockets are stale', async () => {
    let socketIndex = 0;
    const continuesBySocket = new Map<number, string[]>();
    const closedSockets: number[] = [];
    const pendingReleases: Array<() => void> = [];
    let killPooledSockets = false;

    const webSocketFactory = vi.fn(() => {
      const id = ++socketIndex;
      continuesBySocket.set(id, []);
      const listeners = new Map<string, Array<(data?: unknown) => void>>();
      const emit = (event: string, data?: unknown) => {
        for (const fn of [...(listeners.get(event) ?? [])]) fn(data);
      };
      return {
        send(data: string) {
          const payload = JSON.parse(data) as { event?: string; text?: string };
          if (payload.event === 'task_start') {
            queueMicrotask(() =>
              emit(
                'message',
                JSON.stringify({ event: 'task_started', base_resp: { status_code: 0 } }),
              ),
            );
          } else if (payload.event === 'task_continue') {
            continuesBySocket.get(id)?.push(payload.text ?? '');
            if (killPooledSockets && (id === 1 || id === 2)) {
              // Both previously pooled sockets die before emitting audio.
              queueMicrotask(() => emit('close'));
              return;
            }
            const finish = () => {
              emit(
                'message',
                JSON.stringify({
                  event: 'task_continued',
                  data: { audio: Buffer.from([id]).toString('hex') },
                  is_final: true,
                  base_resp: { status_code: 0 },
                }),
              );
            };
            if (id <= 2 && !killPooledSockets) {
              // Hold initial two requests open briefly so both sockets overlap and pool together.
              pendingReleases.push(finish);
            } else {
              queueMicrotask(finish);
            }
          }
        },
        close() {
          closedSockets.push(id);
          emit('close');
        },
        on(event: string, listener: (data?: unknown) => void) {
          const bucket = listeners.get(event) ?? [];
          bucket.push(listener);
          listeners.set(event, bucket);
          if (event === 'open') queueMicrotask(() => listener());
          if (event === 'message') {
            queueMicrotask(() =>
              listener(
                JSON.stringify({ event: 'connected_success', base_resp: { status_code: 0 } }),
              ),
            );
          }
        },
      };
    });

    const registry = createProviderRegistry({ tts: { minimax: MINIMAX_TTS_REGISTRATION } });
    const provider = createTTSProvider({
      registry,
      providers: {
        providers: {
          minimax: {
            apiKey: 'minimax-key',
            baseUrl: 'https://api.minimax.test',
            options: { webSocketFactory },
          },
        },
      },
      voiceSlice: {
        provider: 'minimax',
        model: 'speech-2.8-turbo',
        voiceId: 'voice-1',
        options: { streamingMode: 'websocket' },
      },
    });

    const tone = provider.mapDeliveryTone({});
    const drain = async (text: string) => {
      const out: Uint8Array[] = [];
      for await (const chunk of provider.synthesizeStream(text, tone)) {
        out.push(chunk);
      }
      return out;
    };

    // Prime TWO concurrent sockets into the idle pool.
    const p1 = drain('prime-1');
    const p2 = drain('prime-2');
    await new Promise((r) => setTimeout(r, 15));
    expect(webSocketFactory).toHaveBeenCalledTimes(2);
    expect(pendingReleases).toHaveLength(2);
    for (const release of pendingReleases) release();
    await Promise.all([p1, p2]);

    // Network drop makes BOTH pooled sockets dead on next use.
    killPooledSockets = true;
    const recovered = await drain('after-network-drop');

    // Attempt 0 hit one dead pooled socket (which closed remotely); attempt 1 actively evicted
    // and closed the second idle pooled socket and opened fresh socket #3 instead of reusing it.
    expect(webSocketFactory).toHaveBeenCalledTimes(3);
    expect(Buffer.concat(recovered)).toEqual(Buffer.from([3]));
    expect(closedSockets).toHaveLength(1);
    expect([1, 2]).toContain(closedSockets[0]);
    // Exactly one of the two dead pooled sockets was attempted; the remaining one was evicted
    // and closed by the client without ever sending 'after-network-drop' to it.
    const evictedId = closedSockets[0];
    expect(continuesBySocket.get(evictedId ?? -1)).not.toContain('after-network-drop');
    const deadSocketAttempts =
      (continuesBySocket.get(1)?.includes('after-network-drop') ? 1 : 0) +
      (continuesBySocket.get(2)?.includes('after-network-drop') ? 1 : 0);
    expect(deadSocketAttempts).toBe(1);
    expect(continuesBySocket.get(3)).toEqual(['after-network-drop']);

    await provider.flush?.();
  });

  it('retries once on a fresh socket when a reused pooled socket hits a silent response timeout before first audio', async () => {
    vi.useFakeTimers();
    try {
      let socketIndex = 0;
      const webSocketFactory = vi.fn(() => {
        const id = ++socketIndex;
        let continueCount = 0;
        const listeners = new Map<string, Array<(data?: unknown) => void>>();
        const emit = (event: string, data?: unknown) => {
          for (const fn of [...(listeners.get(event) ?? [])]) fn(data);
        };
        return {
          send(data: string) {
            const payload = JSON.parse(data) as { event?: string };
            if (payload.event === 'task_start') {
              queueMicrotask(() =>
                emit(
                  'message',
                  JSON.stringify({ event: 'task_started', base_resp: { status_code: 0 } }),
                ),
              );
            } else if (payload.event === 'task_continue') {
              continueCount += 1;
              if (id === 1 && continueCount === 2) {
                // Silent half-open reused socket: emits nothing until responseTimeoutMs fires.
                return;
              }
              queueMicrotask(() =>
                emit(
                  'message',
                  JSON.stringify({
                    event: 'task_continued',
                    data: { audio: Buffer.from([id]).toString('hex') },
                    is_final: true,
                    base_resp: { status_code: 0 },
                  }),
                ),
              );
            }
          },
          close() {
            emit('close');
          },
          on(event: string, listener: (data?: unknown) => void) {
            const bucket = listeners.get(event) ?? [];
            bucket.push(listener);
            listeners.set(event, bucket);
            if (event === 'open') queueMicrotask(() => listener());
            if (event === 'message') {
              queueMicrotask(() =>
                listener(
                  JSON.stringify({ event: 'connected_success', base_resp: { status_code: 0 } }),
                ),
              );
            }
          },
        };
      });

      const registry = createProviderRegistry({ tts: { minimax: MINIMAX_TTS_REGISTRATION } });
      const provider = createTTSProvider({
        registry,
        providers: {
          providers: {
            minimax: {
              apiKey: 'minimax-key',
              baseUrl: 'https://api.minimax.test',
              options: { webSocketFactory, responseTimeoutMs: 200 },
            },
          },
        },
        voiceSlice: {
          provider: 'minimax',
          model: 'speech-2.8-turbo',
          voiceId: 'voice-1',
          options: { streamingMode: 'websocket' },
        },
      });

      const tone = provider.mapDeliveryTone({});
      // Call 1 opens socket #1 and caches it.
      for await (const _chunk of provider.synthesizeStream('prime', tone)) {
        // drain
      }
      expect(webSocketFactory).toHaveBeenCalledTimes(1);

      // Call 2 reuses socket #1 which goes silent -> hits timeout -> retries on fresh socket #2.
      const chunks2: Uint8Array[] = [];
      const run2 = (async () => {
        for await (const chunk of provider.synthesizeStream('retry-after-silent-timeout', tone)) {
          chunks2.push(chunk);
        }
      })();
      await vi.advanceTimersByTimeAsync(200);
      await run2;

      expect(webSocketFactory).toHaveBeenCalledTimes(2);
      expect(Buffer.concat(chunks2)).toEqual(Buffer.from([2]));
      await provider.flush?.();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does NOT retry when a reused pooled socket returns MiniMax rate-limit status 1002', async () => {
    let socketIndex = 0;
    const submittedTexts: string[] = [];

    const webSocketFactory = vi.fn(() => {
      const id = ++socketIndex;
      let continueCount = 0;
      const listeners = new Map<string, Array<(data?: unknown) => void>>();
      const emit = (event: string, data?: unknown) => {
        for (const fn of [...(listeners.get(event) ?? [])]) fn(data);
      };
      return {
        send(data: string) {
          const payload = JSON.parse(data) as { event?: string; text?: string };
          if (payload.event === 'task_start') {
            queueMicrotask(() =>
              emit(
                'message',
                JSON.stringify({ event: 'task_started', base_resp: { status_code: 0 } }),
              ),
            );
          } else if (payload.event === 'task_continue') {
            continueCount += 1;
            submittedTexts.push(payload.text ?? '');
            if (id === 1 && continueCount === 2) {
              queueMicrotask(() =>
                emit(
                  'message',
                  JSON.stringify({
                    event: 'task_failed',
                    base_resp: { status_code: 1002, status_msg: 'rate limit exceeded' },
                    trace_id: 'rl-1002',
                  }),
                ),
              );
              return;
            }
            queueMicrotask(() =>
              emit(
                'message',
                JSON.stringify({
                  event: 'task_continued',
                  data: { audio: '0102' },
                  is_final: true,
                  base_resp: { status_code: 0 },
                }),
              ),
            );
          }
        },
        close() {
          emit('close');
        },
        on(event: string, listener: (data?: unknown) => void) {
          const bucket = listeners.get(event) ?? [];
          bucket.push(listener);
          listeners.set(event, bucket);
          if (event === 'open') queueMicrotask(() => listener());
          if (event === 'message') {
            queueMicrotask(() =>
              listener(
                JSON.stringify({ event: 'connected_success', base_resp: { status_code: 0 } }),
              ),
            );
          }
        },
      };
    });

    const registry = createProviderRegistry({ tts: { minimax: MINIMAX_TTS_REGISTRATION } });
    const provider = createTTSProvider({
      registry,
      providers: {
        providers: {
          minimax: {
            apiKey: 'minimax-key',
            baseUrl: 'https://api.minimax.test',
            options: { webSocketFactory },
          },
        },
      },
      voiceSlice: {
        provider: 'minimax',
        model: 'speech-2.8-turbo',
        voiceId: 'voice-1',
        options: { streamingMode: 'websocket' },
      },
    });

    const tone = provider.mapDeliveryTone({});
    // Prime socket #1 in the pool.
    for await (const _chunk of provider.synthesizeStream('first', tone)) {
      // drain
    }
    expect(webSocketFactory).toHaveBeenCalledTimes(1);

    // Second sentence reuses socket #1 and gets MiniMax status 1002 -> must NOT retry!
    await expect(async () => {
      for await (const _chunk of provider.synthesizeStream('rate-limited-sentence', tone)) {
        // drain
      }
    }).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof PlumbusError &&
        error.code === ErrorCode.Internal &&
        error.metadata?.statusCode === 1002 &&
        error.metadata?.category === 'rateLimit',
    );

    expect(webSocketFactory).toHaveBeenCalledTimes(1);
    expect(submittedTexts.filter((t) => t === 'rate-limited-sentence')).toHaveLength(1);
  });

  it('bounds incoming WebSocket frame queue with pause/resume and aborts on ceiling overflow when consumer is blocked', async () => {
    const pauseSpy = vi.fn();
    const resumeSpy = vi.fn();
    const closeSpy = vi.fn();
    let emitMessage!: (data: string) => void;

    const webSocketFactory = vi.fn(() => {
      const listeners = new Map<string, Array<(data?: unknown) => void>>();
      const emit = (event: string, data?: unknown) => {
        for (const fn of [...(listeners.get(event) ?? [])]) fn(data);
      };
      emitMessage = (data: string) => emit('message', data);
      return {
        send(data: string) {
          const payload = JSON.parse(data) as { event?: string };
          if (payload.event === 'task_start') {
            queueMicrotask(() =>
              emit(
                'message',
                JSON.stringify({ event: 'task_started', base_resp: { status_code: 0 } }),
              ),
            );
          } else if (payload.event === 'task_continue') {
            // Emit first small chunk so consumer blocks after receiving chunk 1.
            queueMicrotask(() =>
              emit(
                'message',
                JSON.stringify({
                  event: 'task_continued',
                  data: { audio: '0102' },
                  is_final: false,
                  base_resp: { status_code: 0 },
                }),
              ),
            );
          }
        },
        pause() {
          pauseSpy();
        },
        resume() {
          resumeSpy();
        },
        close() {
          closeSpy();
          emit('close');
        },
        on(event: string, listener: (data?: unknown) => void) {
          const bucket = listeners.get(event) ?? [];
          bucket.push(listener);
          listeners.set(event, bucket);
          if (event === 'open') queueMicrotask(() => listener());
          if (event === 'message') {
            queueMicrotask(() =>
              listener(
                JSON.stringify({ event: 'connected_success', base_resp: { status_code: 0 } }),
              ),
            );
          }
        },
      };
    });

    const registry = createProviderRegistry({ tts: { minimax: MINIMAX_TTS_REGISTRATION } });
    const provider = createTTSProvider({
      registry,
      providers: {
        providers: {
          minimax: {
            apiKey: 'minimax-key',
            baseUrl: 'https://api.minimax.test',
            options: { webSocketFactory },
          },
        },
      },
      voiceSlice: {
        provider: 'minimax',
        model: 'speech-2.8-turbo',
        voiceId: 'voice-1',
        options: { streamingMode: 'websocket' },
      },
    });

    const tone = provider.mapDeliveryTone({});
    const iterator = provider.synthesizeStream('blocked-consumer', tone)[Symbol.asyncIterator]();

    // Read chunk 1, then leave consumer blocked while server floods > 1 MiB of frames.
    const first = await iterator.next();
    expect(first.done).toBe(false);

    // 128 KiB hex string per frame -> 10 frames (~1.28 MiB) exceeds the 1 MiB ceiling.
    const largeHex = 'ab'.repeat(64 * 1024);
    const largeFrame = JSON.stringify({
      event: 'task_continued',
      data: { audio: largeHex },
      is_final: false,
      base_resp: { status_code: 0 },
    });

    for (let i = 0; i < 10; i += 1) {
      emitMessage(largeFrame);
    }

    // High-water mark triggered pause(), and exceeding 1 MiB closed the socket immediately.
    expect(pauseSpy).toHaveBeenCalledTimes(1);
    expect(closeSpy).toHaveBeenCalledTimes(1);

    await expect(iterator.next()).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof PlumbusError &&
        error.code === ErrorCode.Internal &&
        error.metadata?.category === 'backpressure',
    );
    expect(webSocketFactory).toHaveBeenCalledTimes(1);

    // Also verify pause -> resume cycle when buffered bytes stay under the 1 MiB hard ceiling.
    pauseSpy.mockClear();
    resumeSpy.mockClear();
    closeSpy.mockClear();
    const iter2 = provider.synthesizeStream('slow-then-resumed', tone)[Symbol.asyncIterator]();
    const c1 = await iter2.next();
    expect(c1.done).toBe(false);

    // Emit 3 × 128 KiB frames (~384 KiB: above 256 KiB pause mark, below 1 MiB hard ceiling) + final.
    emitMessage(largeFrame);
    emitMessage(largeFrame);
    emitMessage(largeFrame);
    emitMessage(
      JSON.stringify({
        event: 'task_continued',
        data: { audio: '0304' },
        is_final: true,
        base_resp: { status_code: 0 },
      }),
    );
    expect(pauseSpy).toHaveBeenCalledTimes(1);
    expect(closeSpy).not.toHaveBeenCalled();

    const remaining: Uint8Array[] = [];
    while (true) {
      const next = await iter2.next();
      if (next.done) break;
      remaining.push(next.value);
    }
    expect(remaining).toHaveLength(4);
    expect(resumeSpy).toHaveBeenCalledTimes(1);
    await provider.flush?.();
  });

  it('calls resume() before close() when aborting a paused WebSocket session', async () => {
    const callOrder: string[] = [];
    let emitMessage!: (data: string) => void;

    const webSocketFactory = vi.fn(() => {
      const listeners = new Map<string, Array<(data?: unknown) => void>>();
      const emit = (event: string, data?: unknown) => {
        for (const fn of [...(listeners.get(event) ?? [])]) fn(data);
      };
      emitMessage = (data: string) => emit('message', data);
      return {
        send(data: string) {
          const payload = JSON.parse(data) as { event?: string };
          if (payload.event === 'task_start') {
            queueMicrotask(() =>
              emit(
                'message',
                JSON.stringify({ event: 'task_started', base_resp: { status_code: 0 } }),
              ),
            );
          } else if (payload.event === 'task_continue') {
            queueMicrotask(() =>
              emit(
                'message',
                JSON.stringify({
                  event: 'task_continued',
                  data: { audio: '0102' },
                  is_final: false,
                  base_resp: { status_code: 0 },
                }),
              ),
            );
          }
        },
        pause() {
          callOrder.push('pause');
        },
        resume() {
          callOrder.push('resume');
        },
        close() {
          callOrder.push('close');
          emit('close');
        },
        on(event: string, listener: (data?: unknown) => void) {
          const bucket = listeners.get(event) ?? [];
          bucket.push(listener);
          listeners.set(event, bucket);
          if (event === 'open') queueMicrotask(() => listener());
          if (event === 'message') {
            queueMicrotask(() =>
              listener(
                JSON.stringify({ event: 'connected_success', base_resp: { status_code: 0 } }),
              ),
            );
          }
        },
      };
    });

    const registry = createProviderRegistry({ tts: { minimax: MINIMAX_TTS_REGISTRATION } });
    const provider = createTTSProvider({
      registry,
      providers: {
        providers: {
          minimax: {
            apiKey: 'minimax-key',
            baseUrl: 'https://api.minimax.test',
            options: { webSocketFactory },
          },
        },
      },
      voiceSlice: {
        provider: 'minimax',
        model: 'speech-2.8-turbo',
        voiceId: 'voice-1',
        options: { streamingMode: 'websocket' },
      },
    });

    const ac = new AbortController();
    const iter = provider
      .synthesizeStream('paused-then-aborted', provider.mapDeliveryTone({}), ac.signal)
      [Symbol.asyncIterator]();

    const first = await iter.next();
    expect(first.done).toBe(false);

    // Push 3 × 128 KiB frames to trigger pause() without hitting the 1 MiB overflow ceiling.
    const largeFrame = JSON.stringify({
      event: 'task_continued',
      data: { audio: 'ab'.repeat(64 * 1024) },
      is_final: false,
      base_resp: { status_code: 0 },
    });
    emitMessage(largeFrame);
    emitMessage(largeFrame);
    emitMessage(largeFrame);
    expect(callOrder).toEqual(['pause']);

    // Aborting while paused must resume() the socket BEFORE calling close().
    ac.abort();
    const afterAbort = await iter.next();
    expect(afterAbort.done).toBe(true);
    expect(callOrder).toEqual(['pause', 'resume', 'close']);
  });

  it('completes real ws close handshake promptly (< 500 ms) when aborted while paused', async () => {
    // Minimal RFC 6455 loopback server so the real `ws` client from `@plumbus/voice` is exercised.
    const encodeServerTextFrame = (text: string): Buffer => {
      const payload = Buffer.from(text, 'utf8');
      if (payload.length < 126) {
        return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
      }
      if (payload.length < 65_536) {
        const header = Buffer.alloc(4);
        header[0] = 0x81;
        header[1] = 126;
        header.writeUInt16BE(payload.length, 2);
        return Buffer.concat([header, payload]);
      }
      const header = Buffer.alloc(10);
      header[0] = 0x81;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(payload.length), 2);
      return Buffer.concat([header, payload]);
    };

    const serverSockets = new Set<Duplex>();
    const server = createServer();
    server.on('upgrade', (req, socket) => {
      serverSockets.add(socket);
      socket.on('close', () => {
        serverSockets.delete(socket);
      });

      const key = req.headers['sec-websocket-key'];
      const accept = createHash('sha1')
        .update(`${String(key)}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64');
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      socket.write(
        encodeServerTextFrame(
          JSON.stringify({ event: 'connected_success', base_resp: { status_code: 0 } }),
        ),
      );

      let recvBuf = Buffer.alloc(0);
      socket.on('data', (chunk: Buffer) => {
        recvBuf = Buffer.concat([recvBuf, chunk]);
        while (recvBuf.length >= 2) {
          const byte0 = recvBuf[0] ?? 0;
          const byte1 = recvBuf[1] ?? 0;
          const opcode = byte0 & 0x0f;
          const masked = (byte1 & 0x80) !== 0;
          let payloadLen = byte1 & 0x7f;
          let offset = 2;
          if (payloadLen === 126) {
            if (recvBuf.length < 4) return;
            payloadLen = recvBuf.readUInt16BE(2);
            offset = 4;
          } else if (payloadLen === 127) {
            if (recvBuf.length < 10) return;
            payloadLen = Number(recvBuf.readBigUInt64BE(2));
            offset = 10;
          }
          const maskLen = masked ? 4 : 0;
          if (recvBuf.length < offset + maskLen + payloadLen) return;
          const mask = masked ? recvBuf.subarray(offset, offset + 4) : undefined;
          const payload = Buffer.from(
            recvBuf.subarray(offset + maskLen, offset + maskLen + payloadLen),
          );
          if (mask) {
            for (let i = 0; i < payload.length; i += 1) {
              payload[i] = (payload[i] ?? 0) ^ (mask[i % 4] ?? 0);
            }
          }
          recvBuf = recvBuf.subarray(offset + maskLen + payloadLen);

          if (opcode === 0x08) {
            // Echo close frame so the client's `ws` closing handshake completes cleanly.
            socket.write(Buffer.from([0x88, 0x00]));
            socket.end();
            return;
          }
          if (opcode === 0x01) {
            const msg = JSON.parse(payload.toString('utf8')) as { event?: string };
            if (msg.event === 'task_start') {
              socket.write(
                encodeServerTextFrame(
                  JSON.stringify({ event: 'task_started', base_resp: { status_code: 0 } }),
                ),
              );
            } else if (msg.event === 'task_continue') {
              // Send one small chunk + 3 × 128 KiB frames so the real `ws` socket hits pause().
              socket.write(
                encodeServerTextFrame(
                  JSON.stringify({
                    event: 'task_continued',
                    data: { audio: '0102' },
                    is_final: false,
                    base_resp: { status_code: 0 },
                  }),
                ),
              );
              const largeFrame = encodeServerTextFrame(
                JSON.stringify({
                  event: 'task_continued',
                  data: { audio: 'ab'.repeat(64 * 1024) },
                  is_final: false,
                  base_resp: { status_code: 0 },
                }),
              );
              socket.write(largeFrame);
              socket.write(largeFrame);
              socket.write(largeFrame);
            }
          }
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;

    try {
      const defaultFactory = resolveTtsWebSocketFactory({});
      let clientWsClosed!: () => void;
      const clientWsClosedPromise = new Promise<void>((resolve) => {
        clientWsClosed = resolve;
      });
      let clientPaused!: () => void;
      const clientPausedPromise = new Promise<void>((resolve) => {
        clientPaused = resolve;
      });
      const webSocketFactory = (url: string, opts?: { headers?: Record<string, string> }) => {
        const realSocket = defaultFactory(url, opts);
        realSocket.on('close', () => clientWsClosed());
        const origPause = realSocket.pause?.bind(realSocket);
        if (origPause) {
          realSocket.pause = () => {
            origPause();
            clientPaused();
          };
        }
        return realSocket;
      };

      const registry = createProviderRegistry({ tts: { minimax: MINIMAX_TTS_REGISTRATION } });
      const provider = createTTSProvider({
        registry,
        providers: {
          providers: {
            minimax: {
              apiKey: 'minimax-key',
              baseUrl: `http://127.0.0.1:${port}`,
              options: { webSocketFactory },
            },
          },
        },
        voiceSlice: {
          provider: 'minimax',
          model: 'speech-2.8-turbo',
          voiceId: 'voice-1',
          options: { streamingMode: 'websocket' },
        },
      });

      const ac = new AbortController();
      const iter = provider
        .synthesizeStream('real-ws-paused-close', provider.mapDeliveryTone({}), ac.signal)
        [Symbol.asyncIterator]();

      const first = await iter.next();
      expect(first.done).toBe(false);
      // Wait deterministically until the real `ws` client hits the 256 KiB high-water mark and pauses.
      await clientPausedPromise;

      const closeStart = Date.now();
      ac.abort();
      const done = await iter.next();
      expect(done.done).toBe(true);
      await clientWsClosedPromise;
      const closeElapsedMs = Date.now() - closeStart;
      expect(closeElapsedMs).toBeLessThan(500);
      await provider.flush?.();
    } finally {
      for (const s of serverSockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it.each([
    'null',
    'false',
    '[]',
  ])('fails with category "protocol" and does NOT retry when a reused WebSocket receives non-object JSON frame %s', async (badFrame) => {
    let socketIndex = 0;
    const submittedTexts: string[] = [];

    const webSocketFactory = vi.fn(() => {
      const id = ++socketIndex;
      let continueCount = 0;
      const listeners = new Map<string, Array<(data?: unknown) => void>>();
      const emit = (event: string, data?: unknown) => {
        for (const fn of [...(listeners.get(event) ?? [])]) fn(data);
      };
      return {
        send(data: string) {
          const payload = JSON.parse(data) as { event?: string; text?: string };
          if (payload.event === 'task_start') {
            queueMicrotask(() =>
              emit(
                'message',
                JSON.stringify({ event: 'task_started', base_resp: { status_code: 0 } }),
              ),
            );
          } else if (payload.event === 'task_continue') {
            continueCount += 1;
            submittedTexts.push(payload.text ?? '');
            if (id === 1 && continueCount === 2) {
              queueMicrotask(() => emit('message', badFrame));
              return;
            }
            queueMicrotask(() =>
              emit(
                'message',
                JSON.stringify({
                  event: 'task_continued',
                  data: { audio: '0102' },
                  is_final: true,
                  base_resp: { status_code: 0 },
                }),
              ),
            );
          }
        },
        close() {
          emit('close');
        },
        on(event: string, listener: (data?: unknown) => void) {
          const bucket = listeners.get(event) ?? [];
          bucket.push(listener);
          listeners.set(event, bucket);
          if (event === 'open') queueMicrotask(() => listener());
          if (event === 'message') {
            queueMicrotask(() =>
              listener(
                JSON.stringify({ event: 'connected_success', base_resp: { status_code: 0 } }),
              ),
            );
          }
        },
      };
    });

    const registry = createProviderRegistry({ tts: { minimax: MINIMAX_TTS_REGISTRATION } });
    const provider = createTTSProvider({
      registry,
      providers: {
        providers: {
          minimax: {
            apiKey: 'minimax-key',
            baseUrl: 'https://api.minimax.test',
            options: { webSocketFactory },
          },
        },
      },
      voiceSlice: {
        provider: 'minimax',
        model: 'speech-2.8-turbo',
        voiceId: 'voice-1',
        options: { streamingMode: 'websocket' },
      },
    });

    const tone = provider.mapDeliveryTone({});
    // Prime socket #1 in the idle pool.
    for await (const _chunk of provider.synthesizeStream('prime', tone)) {
      // drain
    }
    expect(webSocketFactory).toHaveBeenCalledTimes(1);

    // Reused socket #1 returns a non-object JSON frame -> must fail as protocol error with NO retry.
    await expect(async () => {
      for await (const _chunk of provider.synthesizeStream('bad-frame-sentence', tone)) {
        // drain
      }
    }).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof PlumbusError &&
        error.code === ErrorCode.Internal &&
        error.metadata?.category === 'protocol',
    );

    expect(webSocketFactory).toHaveBeenCalledTimes(1);
    expect(submittedTexts.filter((t) => t === 'bad-frame-sentence')).toHaveLength(1);
    await provider.flush?.();
  });
});
