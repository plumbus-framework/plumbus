import {
  assertBoundedHeapGrowth,
  assertGarbageCollected,
  describe,
  expect,
  it,
  vi,
} from '@plumbus/core/testing';
import { createProviderRegistry, createTTSProvider } from '@plumbus/voice';
import { MINIMAX_TTS_REGISTRATION } from '../minimax-tts.js';

function createMiniMaxProvider(fetcher: ReturnType<typeof vi.fn>) {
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
          options: { fetch: fetcher, streamingMode: 'http' },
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

describe('@plumbus/voice-minimax Tier 2 memory & GC regressions', () => {
  it('cancels stream reader and collects sentinel on mid-stream barge-in abort', async () => {
    let cancelled = 0;
    const audioHex = Buffer.from([1, 2, 3, 4]).toString('hex');
    const sseLine = `data: ${JSON.stringify({
      data: { audio: audioHex, status: 1 },
      base_resp: { status_code: 0, status_msg: 'success' },
    })}\n\n`;

    await assertGarbageCollected(
      async (sentinel) => {
        const fetcher = vi.fn(async () => ({
          ok: true,
          status: 200,
          async text() {
            return '';
          },
          async json() {
            return {};
          },
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              // Capture sentinel in stream closure to prove stream is torn down & GC'd.
              void sentinel.payload.byteLength;
              controller.enqueue(new TextEncoder().encode(sseLine));
            },
            cancel() {
              cancelled += 1;
            },
          }),
        }));

        const provider = createMiniMaxProvider(fetcher);
        const ac = new AbortController();
        for await (const _chunk of provider.synthesizeStream(
          'hello',
          provider.mapDeliveryTone({}),
          { signal: ac.signal },
        )) {
          ac.abort();
          break;
        }
      },
      { label: 'MiniMax SSE stream reader on barge-in abort' },
    );

    expect(cancelled).toBeGreaterThanOrEqual(1);
  });

  it('bounds heap growth across 150 SSE synthesis + abort cycles', async () => {
    const audioHex = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]).toString('hex');
    const sseBytes = new TextEncoder().encode(
      `data: ${JSON.stringify({
        data: { audio: audioHex, status: 1 },
        base_resp: { status_code: 0, status_msg: 'success' },
      })}\n\n`,
    );

    const fetcher = vi.fn(async () => ({
      ok: true,
      status: 200,
      async text() {
        return '';
      },
      async json() {
        return {};
      },
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(sseBytes);
          controller.close();
        },
      }),
    }));

    const provider = createMiniMaxProvider(fetcher);
    const tone = provider.mapDeliveryTone({});

    await assertBoundedHeapGrowth({
      label: 'MiniMax TTS SSE soak',
      warmup: 15,
      iterations: 150,
      maxBytesPerIteration: 8 * 1024,
      fn: async () => {
        let chunks = 0;
        for await (const _chunk of provider.synthesizeStream('test', tone)) {
          chunks += 1;
        }
        expect(chunks).toBe(1);
      },
    });
  });
});
