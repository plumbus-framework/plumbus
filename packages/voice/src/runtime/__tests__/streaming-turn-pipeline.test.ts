import { describe, expect, it } from 'vitest';
import { createTestContext } from '@plumbus/core/testing';
import { defineVoice } from '../../define/defineVoice.js';
import { runStreamingTurnPipeline } from '../streaming-turn-pipeline.js';
import { createMockTTSProvider, createMockTransportProvider } from '../../testing/index.js';

describe('streaming turn pipeline', () => {
  it('streams assistant deltas into TTS while the brain is still running', async () => {
    const events: string[] = [];
    const voice = defineVoice({
      name: 'streamVoice',
      access: {},
      transport: { provider: 'websocket' },
      stt: { provider: 'mock-stt' },
      tts: { provider: 'mock-tts' },
      brain: {
        async run() {
          return { text: 'unused' };
        },
      },
    });

    const ttsProvider = createMockTTSProvider({
      async *synthesizeStream(text: string) {
        events.push(`tts:${text}`);
        yield Uint8Array.from([1]);
      },
    });
    const transportProvider = createMockTransportProvider();
    const ctx = createTestContext();

    const result = await runStreamingTurnPipeline({
      ctx,
      voice,
      sessionId: 'session-1',
      transcriptText: 'hello',
      ttsProvider,
      transportProvider,
      mappedTone: { tone: undefined, providerParams: {} },
      runBrain: async (onDelta) => {
        await onDelta('First sentence. ');
        await onDelta('Second sentence.');
        return 'First sentence. Second sentence.';
      },
    });

    expect(result.responseText).toContain('First sentence');
    expect(events.some((entry) => entry.startsWith('tts:'))).toBe(true);
  });

  it('preserves inter-word spaces from streaming deltas (does not mash words)', async () => {
    const ttsTexts: string[] = [];
    const voice = defineVoice({
      name: 'spaceVoice',
      access: {},
      transport: { provider: 'websocket' },
      stt: { provider: 'mock-stt' },
      tts: { provider: 'mock-tts' },
      brain: {
        async run() {
          return { text: 'unused' };
        },
      },
    });

    const ttsProvider = createMockTTSProvider({
      async *synthesizeStream(text: string) {
        ttsTexts.push(text);
        yield Uint8Array.from([1]);
      },
    });

    await runStreamingTurnPipeline({
      ctx: createTestContext(),
      voice,
      sessionId: 'session-spaces',
      transcriptText: 'hi',
      ttsProvider,
      transportProvider: createMockTransportProvider(),
      mappedTone: { tone: undefined, providerParams: {} },
      // Mimic OpenAI streaming: tokens carry leading spaces as word boundaries.
      runBrain: async (onDelta) => {
        for (const token of ['כן', ',', ' שומעים', ' אותך', '.']) {
          await onDelta(token);
        }
        return 'כן, שומעים אותך.';
      },
    });

    const spoken = ttsTexts.join(' ');
    expect(spoken).toContain('שומעים אותך');
    expect(spoken).not.toContain('שומעיםאותך');
  });

  it('strips sentinel markers at the sentence level', async () => {
    const ttsTexts: string[] = [];
    const voice = defineVoice({
      name: 'markerVoice',
      access: {},
      transport: { provider: 'websocket' },
      stt: { provider: 'mock-stt' },
      tts: { provider: 'mock-tts' },
      brain: {
        async run() {
          return { text: 'unused' };
        },
      },
    });

    const ttsProvider = createMockTTSProvider({
      async *synthesizeStream(text: string) {
        ttsTexts.push(text);
        yield Uint8Array.from([1]);
      },
    });

    await runStreamingTurnPipeline({
      ctx: createTestContext(),
      voice,
      sessionId: 'session-markers',
      transcriptText: 'hi',
      ttsProvider,
      transportProvider: createMockTransportProvider(),
      mappedTone: { tone: undefined, providerParams: {} },
      runBrain: async (onDelta) => {
        await onDelta('Goodbye now. [END_SESSION]');
        return 'Goodbye now. [END_SESSION]';
      },
    });

    const spoken = ttsTexts.join(' ');
    expect(spoken).toContain('Goodbye now.');
    expect(spoken).not.toContain('[END_SESSION]');
  });

  it('prefetches sentence N+1 with concurrency bounded to 2 while preserving strict playback order', async () => {
    const voice = defineVoice({
      name: 'prefetchVoice',
      access: {},
      transport: { provider: 'websocket' },
      stt: { provider: 'mock-stt' },
      tts: { provider: 'mock-tts' },
      brain: {
        async run() {
          return { text: 'unused' };
        },
      },
    });

    let active = 0;
    let maxActive = 0;
    const published: number[] = [];
    let callIndex = 0;

    const ttsProvider = createMockTTSProvider({
      async *synthesizeStream(_text: string) {
        const idx = ++callIndex;
        active += 1;
        if (active > maxActive) maxActive = active;
        try {
          // Make sentence 2 finish faster than sentence 1 to verify strict ordered playback.
          await new Promise((r) => setTimeout(r, idx === 1 ? 35 : 10));
          yield Uint8Array.from([idx * 10 + 1]);
          await new Promise((r) => setTimeout(r, 10));
          yield Uint8Array.from([idx * 10 + 2]);
        } finally {
          active -= 1;
        }
      },
    });

    await runStreamingTurnPipeline({
      ctx: createTestContext(),
      voice,
      sessionId: 'session-prefetch',
      transcriptText: 'tell me four things',
      ttsProvider,
      transportProvider: createMockTransportProvider({
        publishAudio: async (chunk) => {
          published.push(chunk[0] ?? 0);
        },
      }),
      mappedTone: { tone: undefined, providerParams: {} },
      runBrain: async (onDelta) => {
        const sentences = [
          'Sentence number one is long enough to emit immediately. ',
          'Sentence number two is long enough to emit immediately. ',
          'Sentence number three is long enough to emit immediately. ',
          'Sentence number four is long enough to emit immediately.',
        ];
        for (const s of sentences) {
          await onDelta(s);
        }
        return sentences.join('');
      },
    });

    expect(maxActive).toBe(2);
    expect(published).toEqual([11, 12, 21, 22, 31, 32, 41, 42]);
  });

  it('aborts both active and prefetched sentences immediately on barge-in AbortSignal', async () => {
    const voice = defineVoice({
      name: 'bargePrefetchVoice',
      access: {},
      transport: { provider: 'websocket' },
      stt: { provider: 'mock-stt' },
      tts: { provider: 'mock-tts' },
      brain: {
        async run() {
          return { text: 'unused' };
        },
      },
    });

    const signals: AbortSignal[] = [];
    const published: number[] = [];
    const abortController = new AbortController();
    let callIndex = 0;

    const ttsProvider = createMockTTSProvider({
      async *synthesizeStream(_text: string, _params: unknown, signal?: AbortSignal) {
        const idx = ++callIndex;
        if (signal) signals.push(signal);
        yield Uint8Array.from([idx]);
        await new Promise<void>((resolve) => {
          if (signal?.aborted) {
            resolve();
            return;
          }
          const timer = setTimeout(resolve, 2_000);
          timer.unref?.();
          signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              resolve();
            },
            { once: true },
          );
        });
        if (!signal?.aborted) {
          yield Uint8Array.from([idx + 100]);
        }
      },
    });

    await runStreamingTurnPipeline({
      ctx: createTestContext(),
      voice,
      sessionId: 'session-barge-prefetch',
      transcriptText: 'interrupt me',
      ttsProvider,
      transportProvider: createMockTransportProvider({
        publishAudio: async (chunk) => {
          published.push(chunk[0] ?? 0);
          // Wait briefly so sentence 2 starts prefetching, then barge in!
          await new Promise((r) => setTimeout(r, 15));
          abortController.abort();
        },
      }),
      mappedTone: { tone: undefined, providerParams: {} },
      abortSignal: abortController.signal,
      runBrain: async (onDelta) => {
        await onDelta('First sentence is definitely long enough to queue right away. ');
        await onDelta('Second sentence is definitely long enough to prefetch right away. ');
        await onDelta('Third sentence should never start synthesizing after barge-in.');
        return 'First. Second. Third.';
      },
    });

    expect(signals).toHaveLength(2);
    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(true);
    expect(published).toEqual([1]);
  });

  it('aborts prefetched sentence when the active sentence fails', async () => {
    const voice = defineVoice({
      name: 'errorPrefetchVoice',
      access: {},
      transport: { provider: 'websocket' },
      stt: { provider: 'mock-stt' },
      tts: { provider: 'mock-tts' },
      brain: {
        async run() {
          return { text: 'unused' };
        },
      },
    });

    const signals: AbortSignal[] = [];
    let callIndex = 0;

    const ttsProvider = createMockTTSProvider({
      async *synthesizeStream(_text: string, _params: unknown, signal?: AbortSignal) {
        const idx = ++callIndex;
        if (signal) signals.push(signal);
        if (idx === 1) {
          await new Promise((r) => setTimeout(r, 20));
          throw new Error('TTS synthesis boom');
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 2_000);
          timer.unref?.();
          signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              resolve();
            },
            { once: true },
          );
        });
        yield Uint8Array.from([idx]);
      },
    });

    await expect(
      runStreamingTurnPipeline({
        ctx: createTestContext(),
        voice,
        sessionId: 'session-error-prefetch',
        transcriptText: 'fail',
        ttsProvider,
        transportProvider: createMockTransportProvider(),
        mappedTone: { tone: undefined, providerParams: {} },
        runBrain: async (onDelta) => {
          await onDelta('First sentence is long enough to fail during synthesis. ');
          await onDelta('Second sentence is long enough to prefetch and be cancelled.');
          return 'First. Second.';
        },
      }),
    ).rejects.toThrow('TTS synthesis boom');

    expect(signals).toHaveLength(2);
    expect(signals[1]?.aborted).toBe(true);
  });
});
