import { ErrorCode, PlumbusError } from '@plumbus/core';
import { describe, expect, it, vi } from 'vitest';
import { MINIMAX_TTS_REGISTRATION } from '../minimax-tts.js';
import { createMiniMaxProvider } from './minimax-provider.js';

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
    const fetch = vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
      expect(url).toContain('/v1/t2a_v2');
      expect(init?.method).toBe('POST');
      const body = JSON.parse(init?.body ?? '{}') as { stream?: boolean; text?: string };
      expect(body).toMatchObject({
        stream: true,
        output_format: 'hex',
        stream_options: { exclude_aggregated_audio: true },
      });
      expect(body.text).toBe('Shalom');

      const event = {
        data: { audio: '01020304', status: 1 },
        base_resp: { status_code: 0, status_msg: 'success' },
      };
      return new Response(`data: ${JSON.stringify(event)}\n\n`);
    });

    const provider = createMiniMaxProvider({ options: { streamingMode: 'http' } }, { fetch });
    const chunks: Uint8Array[] = [];
    for await (const chunk of provider.synthesizeStream('Shalom', provider.mapDeliveryTone({}))) {
      chunks.push(chunk);
    }

    expect(fetch).toHaveBeenCalled();
    expect(Buffer.concat(chunks)).toEqual(Buffer.from([1, 2, 3, 4]));
  });

  it('plays only status=1 audio and prefers usage_characters from status=2', async () => {
    const playableHex = Buffer.from([1, 2, 3, 4]).toString('hex');
    const aggregatedHex = Buffer.from([9, 9, 9, 9]).toString('hex');
    const fetch = vi.fn(async () => ({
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

    const provider = createMiniMaxProvider({ options: { streamingMode: 'http' } }, { fetch });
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
    const fetch = vi.fn(async (url: string) => {
      expect(url).toBe('https://api.minimax.test/v1/t2a_v2?GroupId=group-123');
      return new Response('');
    });

    const provider = createMiniMaxProvider(
      { options: { streamingMode: 'http' } },
      { fetch, groupId: 'group-123' },
    );
    for await (const _chunk of provider.synthesizeStream('hi', provider.mapDeliveryTone({}))) {
      // drain
    }
    expect(fetch).toHaveBeenCalled();
  });

  it('ignores incomplete trailing SSE frames without a blank-line terminator', async () => {
    const fetch = async () => new Response('data: {"data":{"audio":"09080706","status":1}}');
    const provider = createMiniMaxProvider({ options: { streamingMode: 'http' } }, { fetch });
    const chunks: Uint8Array[] = [];
    for await (const chunk of provider.synthesizeStream('Shalom', provider.mapDeliveryTone({}))) {
      chunks.push(chunk);
    }

    expect(chunks).toEqual([]);
  });

  it.each([
    {
      statusCode: 1004,
      details: 'invalid API key',
      category: 'auth',
      code: ErrorCode.Unauthorized,
      traceId: 'trace-abc',
    },
    {
      statusCode: 1002,
      details: 'rate limited',
      category: 'rateLimit',
      code: ErrorCode.Internal,
      traceId: undefined,
    },
  ])('reports HTTP SSE $category failure for status $statusCode', async ({
    statusCode,
    details,
    category,
    code,
    traceId,
  }) => {
    const event = {
      data: { audio: '', status: 1 },
      base_resp: { status_code: statusCode, status_msg: details },
      trace_id: traceId,
    };
    const fetch = async () => new Response(`data: ${JSON.stringify(event)}\n\n`);
    const provider = createMiniMaxProvider({ options: { streamingMode: 'http' } }, { fetch });
    await expect(
      Array.fromAsync(provider.synthesizeStream('Shalom', provider.mapDeliveryTone({}))),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof PlumbusError &&
        error.code === code &&
        error.metadata?.statusCode === statusCode &&
        error.metadata?.details === details &&
        error.metadata?.category === category &&
        error.metadata?.traceId === traceId,
    );
  });

  it('stops queued SSE events and further reads when aborted between chunks', async () => {
    const controller = new AbortController();
    const body = {
      async *[Symbol.asyncIterator]() {
        const frame = 'data: {"data":{"audio":"0102","status":1}}\n\n';
        yield Buffer.from(`data: [DONE]\n\n${frame}${frame}`);
        expect.fail('Read past abort');
      },
    };
    const fetch = async () => ({ ok: true, status: 200, body });
    const provider = createMiniMaxProvider({ options: { streamingMode: 'http' } }, { fetch });
    const chunks: Uint8Array[] = [];
    for await (const chunk of provider.synthesizeStream('hi', {}, controller.signal)) {
      chunks.push(chunk);
      controller.abort();
    }
    expect(chunks).toHaveLength(1);
    expect(Buffer.concat(chunks)).toEqual(Buffer.from([1, 2]));
  });

  it('streams audio over WebSocket task protocol', async () => {
    const sent: string[] = [];
    const webSocketFactory = vi.fn((url: string) => {
      expect(url).toBe('wss://api.minimax.test/ws/v1/t2a_v2?GroupId=group-ws');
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
        close() {},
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

    const provider = createMiniMaxProvider(
      { model: 'speech-2.8-hd', options: { streamingMode: 'websocket' } },
      { webSocketFactory, groupId: 'group-ws' },
    );

    const chunks: Uint8Array[] = [];
    for await (const chunk of provider.synthesizeStream('Shalom', { pitch: -3 })) {
      chunks.push(chunk);
    }

    expect(webSocketFactory).toHaveBeenCalled();
    expect(JSON.parse(sent[0] ?? '{}')).toMatchObject({
      event: 'task_start',
      model: 'speech-2.8-hd',
      voice_setting: { voice_id: 'voice-1', pitch: -3, speed: 1, vol: 1 },
    });
    expect(JSON.parse(sent[0] ?? '{}')).not.toHaveProperty('stream');
    expect(sent.some((message) => message.includes('"task_continue"'))).toBe(true);
    expect(sent.some((message) => message.includes('"task_finish"'))).toBe(true);
    expect(chunks.length).toBeGreaterThan(0);
    expect(provider.usage()).toEqual([
      expect.objectContaining({ quantity: 11, unit: 'characters' }),
    ]);
  });

  it('throws on WebSocket task_failed / non-zero base_resp', async () => {
    const webSocketFactory = vi.fn((_url: string) => {
      return {
        send() {},
        close() {},
        on(event: string, listener: (data?: unknown) => void) {
          if (event === 'open') {
            queueMicrotask(() => listener());
          }
          if (event === 'message') {
            queueMicrotask(() =>
              listener(
                JSON.stringify({
                  event: 'task_failed',
                  base_resp: { status_code: 1004, status_msg: 'invalid API key' },
                  trace_id: 'ws-trace',
                }),
              ),
            );
          }
        },
      };
    });

    const provider = createMiniMaxProvider(
      { options: { streamingMode: 'websocket' } },
      { webSocketFactory },
    );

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

    const provider = createMiniMaxProvider({}, { fetch: fetchMock });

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
});
