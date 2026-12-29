import { describe, expect, it, vi } from 'vitest';
import { createTestContext } from '@plumbus/core/testing';
import { defineVoice } from '../../define/defineVoice.js';
import { resetTransportAudioOutput, runStreamingTurnPipeline } from '../streaming-turn-pipeline.js';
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

  it('keeps synthesis strictly serial when provider omits maxConcurrentSynthesis', async () => {
    const voice = defineVoice({
      name: 'serialDefaultVoice',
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
          await new Promise((r) => setTimeout(r, 15));
          yield Uint8Array.from([idx]);
        } finally {
          active -= 1;
        }
      },
    });

    await runStreamingTurnPipeline({
      ctx: createTestContext(),
      voice,
      sessionId: 'session-serial-default',
      transcriptText: 'tell me three things',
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
          'Sentence number three is long enough to emit immediately.',
        ];
        for (const s of sentences) {
          await onDelta(s);
        }
        return sentences.join('');
      },
    });

    expect(maxActive).toBe(1);
    expect(published).toEqual([1, 2, 3]);
  });

  it('prefetches sentence N+1 with concurrency bounded to 2 when provider opts in via maxConcurrentSynthesis', async () => {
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
      maxConcurrentSynthesis: 2,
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
      maxConcurrentSynthesis: 2,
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
      maxConcurrentSynthesis: 2,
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

  it('rejects the turn when preprocessForTts throws instead of silently succeeding', async () => {
    const voice = defineVoice({
      name: 'preprocessFailVoice',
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

    const published: Uint8Array[] = [];
    await expect(
      runStreamingTurnPipeline({
        ctx: createTestContext(),
        voice,
        sessionId: 'session-preprocess-fail',
        transcriptText: 'hi',
        ttsProvider: createMockTTSProvider({
          maxConcurrentSynthesis: 2,
          async *synthesizeStream() {
            yield Uint8Array.from([1, 2]);
          },
        }),
        transportProvider: createMockTransportProvider({
          publishAudio: async (chunk) => {
            published.push(chunk);
          },
        }),
        mappedTone: { tone: undefined, providerParams: {} },
        preprocessForTts: async () => {
          throw new Error('preprocess kaboom');
        },
        runBrain: async (onDelta) => {
          await onDelta('First sentence is long enough to trigger preprocessing. ');
          return 'First sentence is long enough to trigger preprocessing.';
        },
      }),
    ).rejects.toThrow('preprocess kaboom');

    expect(published).toHaveLength(0);
  });

  it('publishes zero audio chunks after brain rejection and aborts in-flight synthesis', async () => {
    const voice = defineVoice({
      name: 'brainFailVoice',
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

    const publishedAfterFailure: number[] = [];
    let brainFailed = false;
    let synthAborted = false;

    const ttsProvider = createMockTTSProvider({
      maxConcurrentSynthesis: 2,
      async *synthesizeStream(_text: string, _params: unknown, signal?: AbortSignal) {
        // Delay slightly so the brain rejects while synthesis is in flight.
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 60);
          timer.unref?.();
          signal?.addEventListener(
            'abort',
            () => {
              synthAborted = true;
              clearTimeout(timer);
              resolve();
            },
            { once: true },
          );
        });
        if (!signal?.aborted) {
          yield Uint8Array.from([99]);
        }
      },
    });

    await expect(
      runStreamingTurnPipeline({
        ctx: createTestContext(),
        voice,
        sessionId: 'session-brain-fail',
        transcriptText: 'fail brain',
        ttsProvider,
        transportProvider: createMockTransportProvider({
          publishAudio: async (chunk) => {
            if (brainFailed) {
              publishedAfterFailure.push(chunk[0] ?? 0);
            }
          },
        }),
        mappedTone: { tone: undefined, providerParams: {} },
        runBrain: async (onDelta) => {
          await onDelta('First sentence queued right before the brain explodes. ');
          await new Promise((r) => setTimeout(r, 15));
          brainFailed = true;
          throw new Error('brain exploded');
        },
      }),
    ).rejects.toThrow('brain exploded');

    // Wait briefly to guarantee no straggling background publish fires after rejection.
    await new Promise((r) => setTimeout(r, 80));
    expect(synthAborted).toBe(true);
    expect(publishedAfterFailure).toEqual([]);
  });

  it('rejects immediately on TTS failure without waiting for a slow 3s brain', async () => {
    const voice = defineVoice({
      name: 'fastFailSlowBrainVoice',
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

    let slowBrainTimer: ReturnType<typeof setTimeout> | undefined;
    const start = Date.now();
    try {
      await expect(
        runStreamingTurnPipeline({
          ctx: createTestContext(),
          voice,
          sessionId: 'session-tts-fail-slow-brain',
          transcriptText: 'fail fast',
          ttsProvider: createMockTTSProvider({
            maxConcurrentSynthesis: 2,
            synthesizeStream() {
              return {
                [Symbol.asyncIterator]() {
                  return {
                    async next() {
                      throw new Error('immediate tts error');
                    },
                  };
                },
              };
            },
          }),
          transportProvider: createMockTransportProvider(),
          mappedTone: { tone: undefined, providerParams: {} },
          runBrain: async (onDelta) => {
            await onDelta('First sentence triggers TTS immediately while brain keeps thinking. ');
            await new Promise<void>((resolve) => {
              slowBrainTimer = setTimeout(resolve, 3_000);
              slowBrainTimer.unref?.();
            });
            return 'done';
          },
        }),
      ).rejects.toThrow('immediate tts error');
    } finally {
      if (slowBrainTimer) clearTimeout(slowBrainTimer);
    }

    const elapsedMs = Date.now() - start;
    expect(elapsedMs).toBeLessThan(100);
  });

  it('tears down immediately on barge-in without waiting for a slow preprocessForTts', async () => {
    const voice = defineVoice({
      name: 'bargeSlowPreprocessVoice',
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

    const abortController = new AbortController();
    let slowPreprocessTimer: ReturnType<typeof setTimeout> | undefined;
    let preprocessCalls = 0;

    const start = Date.now();
    try {
      await runStreamingTurnPipeline({
        ctx: createTestContext(),
        voice,
        sessionId: 'session-barge-slow-preprocess',
        transcriptText: 'interrupt preprocessor',
        ttsProvider: createMockTTSProvider({
          maxConcurrentSynthesis: 2,
          async *synthesizeStream() {
            yield Uint8Array.from([7]);
          },
        }),
        transportProvider: createMockTransportProvider({
          publishAudio: async () => {
            // Give prefetcher a tick to enter slow preprocessForTts for sentence 2, then barge in.
            await new Promise((r) => setTimeout(r, 10));
            abortController.abort();
          },
        }),
        mappedTone: { tone: undefined, providerParams: {} },
        abortSignal: abortController.signal,
        preprocessForTts: async (text) => {
          preprocessCalls += 1;
          if (preprocessCalls === 1) return text;
          // Simulate a stalled 3s preprocessor that eventually rejects after abort.
          return await new Promise<string>((_resolve, reject) => {
            slowPreprocessTimer = setTimeout(
              () => reject(new Error('late preprocess error')),
              3_000,
            );
            slowPreprocessTimer.unref?.();
          });
        },
        runBrain: async (onDelta) => {
          await onDelta('First sentence finishes preprocessing immediately and plays. ');
          await onDelta('Second sentence gets stuck inside a slow preprocessor.');
          return 'First. Second.';
        },
      });
    } finally {
      if (slowPreprocessTimer) clearTimeout(slowPreprocessTimer);
    }

    const elapsedMs = Date.now() - start;
    expect(preprocessCalls).toBe(2);
    expect(elapsedMs).toBeLessThan(100);
  });

  it('snapshots queued audio chunks so a provider reusing a mutable buffer cannot corrupt playback', async () => {
    const voice = defineVoice({
      name: 'mutableBufferVoice',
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

    const published: number[] = [];
    const ttsProvider = createMockTTSProvider({
      async *synthesizeStream() {
        const shared = new Uint8Array(1);
        shared[0] = 1;
        yield shared;
        // Immediately mutate the reused buffer before the consumer drains chunk 1.
        shared[0] = 2;
        yield shared;
      },
    });

    await runStreamingTurnPipeline({
      ctx: createTestContext(),
      voice,
      sessionId: 'session-mutable-buffer',
      transcriptText: 'buffer aliasing',
      ttsProvider,
      transportProvider: createMockTransportProvider({
        publishAudio: async (chunk) => {
          // Delay consumer so producer yields both chunks before chunk 1 is read.
          await new Promise((r) => setTimeout(r, 10));
          published.push(chunk[0] ?? 0);
        },
      }),
      mappedTone: { tone: undefined, providerParams: {} },
      runBrain: async (onDelta) => {
        await onDelta('One complete sentence for mutable buffer testing.');
        return 'One complete sentence for mutable buffer testing.';
      },
    });

    expect(published).toEqual([1, 2]);
  });

  it('applies byte-based backpressure to pause the TTS producer when the consumer is blocked', async () => {
    const voice = defineVoice({
      name: 'backpressureVoice',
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

    const chunkBytes = 64 * 1024; // 64 KiB -> 4 chunks hit the 256 KiB ceiling
    const totalChunks = 8;
    let produced = 0;
    let consumed = 0;
    let releaseFirstPublish!: () => void;
    const firstPublishBlocked = new Promise<void>((resolve) => {
      releaseFirstPublish = resolve;
    });
    let firstChunkEntered!: () => void;
    const consumerEntered = new Promise<void>((resolve) => {
      firstChunkEntered = resolve;
    });

    const ttsProvider = createMockTTSProvider({
      async *synthesizeStream() {
        for (let i = 0; i < totalChunks; i += 1) {
          produced += 1;
          yield new Uint8Array(chunkBytes).fill(i + 1);
        }
      },
    });

    const pipelinePromise = runStreamingTurnPipeline({
      ctx: createTestContext(),
      voice,
      sessionId: 'session-backpressure',
      transcriptText: 'backpressure',
      ttsProvider,
      transportProvider: createMockTransportProvider({
        publishAudio: async () => {
          consumed += 1;
          if (consumed === 1) {
            firstChunkEntered();
            await firstPublishBlocked;
          }
        },
      }),
      mappedTone: { tone: undefined, providerParams: {} },
      runBrain: async (onDelta) => {
        await onDelta('One complete sentence that streams many large audio chunks.');
        return 'One complete sentence that streams many large audio chunks.';
      },
    });

    await consumerEntered;
    // Allow producer microtasks to fill the queue up to the backpressure ceiling.
    await new Promise((r) => setTimeout(r, 25));
    // Chunk 1 was shifted by consumer, chunks 2..5 fill 256 KiB, chunk 6 blocks before push.
    expect(produced).toBeLessThan(totalChunks);

    releaseFirstPublish();
    await pipelinePromise;
    expect(produced).toBe(totalChunks);
    expect(consumed).toBe(totalChunks);
  });

  it('awaits in-flight TTS generator async cleanup on barge-in so the next turn never overlaps on a serial provider', async () => {
    const voice = defineVoice({
      name: 'serialBargeCleanupVoice',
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
    let maxConcurrent = 0;
    let cleanupFinished = false;
    let callIndex = 0;

    const ttsProvider = createMockTTSProvider({
      async *synthesizeStream(_text: string, _params: unknown, signal?: AbortSignal) {
        const idx = ++callIndex;
        active += 1;
        if (active > maxConcurrent) maxConcurrent = active;
        try {
          yield Uint8Array.from([idx]);
          if (idx === 1) {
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
          }
        } finally {
          if (idx === 1) {
            await new Promise((r) => setTimeout(r, 50));
            cleanupFinished = true;
          }
          active -= 1;
        }
      },
    });

    const abortController = new AbortController();
    await runStreamingTurnPipeline({
      ctx: createTestContext(),
      voice,
      sessionId: 'session-serial-barge-1',
      transcriptText: 'turn one',
      ttsProvider,
      transportProvider: createMockTransportProvider({
        publishAudio: async () => {
          abortController.abort();
        },
      }),
      mappedTone: { tone: undefined, providerParams: {} },
      abortSignal: abortController.signal,
      runBrain: async (onDelta) => {
        await onDelta('First turn sentence that gets barged in while streaming.');
        return 'First turn sentence that gets barged in while streaming.';
      },
    });

    // Turn 1 must not resolve until its provider generator finished async teardown.
    expect(cleanupFinished).toBe(true);

    const turn2Published: number[] = [];
    await runStreamingTurnPipeline({
      ctx: createTestContext(),
      voice,
      sessionId: 'session-serial-barge-2',
      transcriptText: 'turn two',
      ttsProvider,
      transportProvider: createMockTransportProvider({
        publishAudio: async (chunk) => {
          turn2Published.push(chunk[0] ?? 0);
        },
      }),
      mappedTone: { tone: undefined, providerParams: {} },
      runBrain: async (onDelta) => {
        await onDelta('Second turn sentence starts immediately after barge-in.');
        return 'Second turn sentence starts immediately after barge-in.';
      },
    });

    expect(maxConcurrent).toBe(1);
    expect(turn2Published).toEqual([2]);
  });

  it('awaits in-flight TTS generator async cleanup after TTS failure so the next turn never overlaps on a serial provider', async () => {
    const voice = defineVoice({
      name: 'serialFailureCleanupVoice',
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
    let maxConcurrent = 0;
    let cleanupFinished = false;
    let callIndex = 0;

    const ttsProvider = createMockTTSProvider({
      async *synthesizeStream() {
        const idx = ++callIndex;
        active += 1;
        if (active > maxConcurrent) maxConcurrent = active;
        try {
          if (idx === 1) {
            throw new Error('turn 1 tts boom');
          }
          yield Uint8Array.from([idx]);
        } finally {
          if (idx === 1) {
            await new Promise((r) => setTimeout(r, 50));
            cleanupFinished = true;
          }
          active -= 1;
        }
      },
    });

    await expect(
      runStreamingTurnPipeline({
        ctx: createTestContext(),
        voice,
        sessionId: 'session-serial-fail-1',
        transcriptText: 'fail turn one',
        ttsProvider,
        transportProvider: createMockTransportProvider(),
        mappedTone: { tone: undefined, providerParams: {} },
        runBrain: async (onDelta) => {
          await onDelta('First turn sentence triggers a failing TTS synthesis.');
          return 'First turn sentence triggers a failing TTS synthesis.';
        },
      }),
    ).rejects.toThrow('turn 1 tts boom');

    expect(cleanupFinished).toBe(true);

    const turn2Published: number[] = [];
    await runStreamingTurnPipeline({
      ctx: createTestContext(),
      voice,
      sessionId: 'session-serial-fail-2',
      transcriptText: 'turn two after failure',
      ttsProvider,
      transportProvider: createMockTransportProvider({
        publishAudio: async (chunk) => {
          turn2Published.push(chunk[0] ?? 0);
        },
      }),
      mappedTone: { tone: undefined, providerParams: {} },
      runBrain: async (onDelta) => {
        await onDelta('Second turn sentence starts immediately after turn one failure.');
        return 'Second turn sentence starts immediately after turn one failure.';
      },
    });

    expect(maxConcurrent).toBe(1);
    expect(turn2Published).toEqual([2]);
  });

  it('rejects immediately when lookahead sentence 2 fails while sentence 1 is blocked', async () => {
    const voice = defineVoice({
      name: 'lookaheadImmediateErrorVoice',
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

    let sentence1Signal: AbortSignal | undefined;
    let sentence1Timer: ReturnType<typeof setTimeout> | undefined;
    let callIndex = 0;

    const ttsProvider = createMockTTSProvider({
      maxConcurrentSynthesis: 2,
      async *synthesizeStream(_text: string, _params: unknown, signal?: AbortSignal) {
        const idx = ++callIndex;
        if (idx === 1) {
          sentence1Signal = signal;
          // Sentence 1 stalls waiting for its first chunk until aborted.
          await new Promise<void>((resolve) => {
            if (signal?.aborted) {
              resolve();
              return;
            }
            sentence1Timer = setTimeout(resolve, 3_000);
            sentence1Timer.unref?.();
            signal?.addEventListener(
              'abort',
              () => {
                if (sentence1Timer) clearTimeout(sentence1Timer);
                resolve();
              },
              { once: true },
            );
          });
          if (!signal?.aborted) {
            yield Uint8Array.from([1]);
          }
          return;
        }
        // Sentence 2 (lookahead) fails immediately!
        throw new Error('lookahead sentence 2 boom');
      },
    });

    const start = Date.now();
    try {
      await expect(
        runStreamingTurnPipeline({
          ctx: createTestContext(),
          voice,
          sessionId: 'session-lookahead-fail-fast',
          transcriptText: 'fail lookahead',
          ttsProvider,
          transportProvider: createMockTransportProvider(),
          mappedTone: { tone: undefined, providerParams: {} },
          runBrain: async (onDelta) => {
            await onDelta('First sentence is long enough to start synthesizing and stall. ');
            await onDelta('Second sentence is long enough to prefetch and fail right away.');
            return 'First. Second.';
          },
        }),
      ).rejects.toThrow('lookahead sentence 2 boom');
    } finally {
      if (sentence1Timer) clearTimeout(sentence1Timer);
    }

    const elapsedMs = Date.now() - start;
    expect(elapsedMs).toBeLessThan(1_000);
    expect(sentence1Signal?.aborted).toBe(true);
  });

  it.each([
    'onEvent',
    'onAudioChunk',
    'publishAudio',
  ] as const)('propagates lookahead sentence 2 failure promptly even when %s is blocked', async (blockedCallback) => {
    const voice = defineVoice({
      name: `lookaheadBlocked_${blockedCallback}`,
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

    let callbackEntered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      callbackEntered = resolve;
    });
    let callbackTimer: ReturnType<typeof setTimeout> | undefined;
    let sentence1Signal: AbortSignal | undefined;
    let callIndex = 0;

    const blockCallback = () => {
      callbackEntered();
      return new Promise<void>((_resolve, reject) => {
        // Reject late after abort to also verify abandoned callbacks produce no unhandled rejections.
        callbackTimer = setTimeout(
          () => reject(new Error(`late ${blockedCallback} failure`)),
          5_000,
        );
        callbackTimer.unref?.();
      });
    };

    const ttsProvider = createMockTTSProvider({
      maxConcurrentSynthesis: 2,
      async *synthesizeStream(_text: string, _params: unknown, signal?: AbortSignal) {
        const idx = ++callIndex;
        if (idx === 1) {
          sentence1Signal = signal;
          yield Uint8Array.from([1, 2, 3]);
          // Keep sentence 1 open until aborted so the publisher stays inside sentence 1's blocked callback.
          await new Promise<void>((resolve) => {
            if (signal?.aborted) {
              resolve();
              return;
            }
            const timer = setTimeout(resolve, 5_000);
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
          return;
        }
        // Wait until the publisher is actively blocked inside the target callback, then fail lookahead.
        await enteredPromise;
        throw new Error(`lookahead boom while ${blockedCallback} blocked`);
      },
    });

    const start = Date.now();
    try {
      await expect(
        runStreamingTurnPipeline({
          ctx: createTestContext(),
          voice,
          sessionId: `session-lookahead-blocked-${blockedCallback}`,
          transcriptText: 'fail while callback blocked',
          ttsProvider,
          transportProvider: createMockTransportProvider({
            publishAudio:
              blockedCallback === 'publishAudio' ? () => blockCallback() : async () => {},
          }),
          onEvent: blockedCallback === 'onEvent' ? () => blockCallback() : undefined,
          onAudioChunk: blockedCallback === 'onAudioChunk' ? () => blockCallback() : undefined,
          mappedTone: { tone: undefined, providerParams: {} },
          runBrain: async (onDelta) => {
            await onDelta('First sentence emits audio and blocks inside the consumer callback. ');
            await onDelta('Second sentence prefetches concurrently and fails immediately.');
            return 'First. Second.';
          },
        }),
      ).rejects.toThrow(`lookahead boom while ${blockedCallback} blocked`);
    } finally {
      if (callbackTimer) clearTimeout(callbackTimer);
    }

    const elapsedMs = Date.now() - start;
    expect(elapsedMs).toBeLessThan(1_000);
    expect(sentence1Signal?.aborted).toBe(true);
  });

  it('enforces the 256 KiB audio queue bound accounting for incoming chunk bytes and allows a single oversized chunk without deadlock', async () => {
    const voice = defineVoice({
      name: 'strictByteBoundVoice',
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

    // 1) Three 200 KiB chunks while playback is blocked: only 1 chunk (200 KiB <= 256 KiB)
    //    may be accepted into the queue at a time; chunk 2 (which would push queued bytes to
    //    400 KiB) must wait before being snapshotted/pushed.
    const chunk200KiB = 200 * 1024;
    let acceptedLargeChunks = 0;
    const publishGateResolvers: Array<() => void> = [];
    const publishedSizes: number[] = [];
    let firstPublishEntered!: () => void;
    const firstPublishReady = new Promise<void>((resolve) => {
      firstPublishEntered = resolve;
    });

    const ttsProvider = createMockTTSProvider({
      async *synthesizeStream() {
        // Initial 1-byte chunk parks the consumer inside publishAudio.
        yield Uint8Array.from([1]);
        for (let i = 0; i < 3; i += 1) {
          yield new Uint8Array(chunk200KiB).fill(i + 1);
          // Resumes only after the pipeline pushed the yielded chunk into the prefetch queue.
          acceptedLargeChunks += 1;
        }
      },
    });

    const turnPromise = runStreamingTurnPipeline({
      ctx: createTestContext(),
      voice,
      sessionId: 'session-strict-256k-bound',
      transcriptText: 'three 200 KiB chunks',
      ttsProvider,
      transportProvider: createMockTransportProvider({
        publishAudio: async (chunk) => {
          publishedSizes.push(chunk.byteLength);
          if (publishedSizes.length === 1) {
            firstPublishEntered();
          }
          await new Promise<void>((resolve) => {
            publishGateResolvers.push(resolve);
          });
        },
      }),
      mappedTone: { tone: undefined, providerParams: {} },
      runBrain: async (onDelta) => {
        await onDelta('One sentence yielding three 200 KiB chunks while playback is blocked.');
        return 'One sentence yielding three 200 KiB chunks while playback is blocked.';
      },
    });

    await firstPublishReady;
    await vi.waitFor(() => {
      expect(acceptedLargeChunks).toBe(1);
      expect(publishGateResolvers).toHaveLength(1);
    });
    // Yield a microtask turn to verify chunk 2 remains blocked behind the 256 KiB ceiling.
    await Promise.resolve();
    expect(acceptedLargeChunks).toBe(1);
    expect(acceptedLargeChunks * chunk200KiB).toBeLessThanOrEqual(256 * 1024);

    // Release chunk 0 -> consumer shifts chunk 1 and blocks on it, allowing chunk 2 into the queue.
    publishGateResolvers.shift()?.();
    await vi.waitFor(() => {
      expect(acceptedLargeChunks).toBe(2);
      expect(publishGateResolvers).toHaveLength(1);
    });

    // Release chunk 1 -> consumer shifts chunk 2 and blocks on it, allowing chunk 3 into the queue.
    publishGateResolvers.shift()?.();
    await vi.waitFor(() => {
      expect(acceptedLargeChunks).toBe(3);
      expect(publishGateResolvers).toHaveLength(1);
    });

    // Release chunk 2 and chunk 3 deterministically once each enters publishAudio.
    publishGateResolvers.shift()?.();
    await vi.waitFor(() => expect(publishGateResolvers).toHaveLength(1));
    publishGateResolvers.shift()?.();
    await turnPromise;
    expect(publishedSizes).toEqual([1, chunk200KiB, chunk200KiB, chunk200KiB]);

    // 2) Single oversized 300 KiB chunk (> 256 KiB ceiling) enters when queue is empty without deadlock.
    const chunk300KiB = 300 * 1024;
    const oversizedPublished: number[] = [];
    await runStreamingTurnPipeline({
      ctx: createTestContext(),
      voice,
      sessionId: 'session-single-oversized-chunk',
      transcriptText: 'one 300 KiB chunk',
      ttsProvider: createMockTTSProvider({
        async *synthesizeStream() {
          yield new Uint8Array(chunk300KiB).fill(7);
          yield new Uint8Array(16).fill(8);
        },
      }),
      transportProvider: createMockTransportProvider({
        publishAudio: async (chunk) => {
          oversizedPublished.push(chunk.byteLength);
        },
      }),
      mappedTone: { tone: undefined, providerParams: {} },
      runBrain: async (onDelta) => {
        await onDelta('One sentence yielding a single 300 KiB chunk followed by a tail chunk.');
        return 'One sentence yielding a single 300 KiB chunk followed by a tail chunk.';
      },
    });
    expect(oversizedPublished).toEqual([chunk300KiB, 16]);
  });

  it('resets outbound audio on lookahead failure so blocked multi-frame publish emits zero further frames after rejection', async () => {
    const voice = defineVoice({
      name: 'resetAudioOnLookaheadFailVoice',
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

    let generation = 0;
    let capturedFrames = 0;
    let firstFrameBlocked!: () => void;
    const firstFrameEntered = new Promise<void>((resolve) => {
      firstFrameBlocked = resolve;
    });
    let releaseFirstFrame!: () => void;
    const firstFrameGate = new Promise<void>((resolve) => {
      releaseFirstFrame = resolve;
    });
    const resetAudioOutput = vi.fn(() => {
      generation += 1;
    });

    let callIndex = 0;
    const ttsProvider = createMockTTSProvider({
      maxConcurrentSynthesis: 2,
      async *synthesizeStream(_text: string, _params: unknown, signal?: AbortSignal) {
        const idx = ++callIndex;
        if (idx === 1) {
          // 10 frames represented as 10 bytes
          yield new Uint8Array(10).fill(1);
          await new Promise<void>((resolve) => {
            if (signal?.aborted) {
              resolve();
              return;
            }
            const timer = setTimeout(resolve, 5_000);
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
          return;
        }
        await firstFrameEntered;
        throw new Error('lookahead failure resets audio');
      },
    });

    const transportProvider = createMockTransportProvider({
      publishAudio: async (chunk) => {
        const myGen = generation;
        for (let i = 0; i < chunk.byteLength; i += 1) {
          if (myGen !== generation) return;
          capturedFrames += 1;
          if (capturedFrames === 1) {
            firstFrameBlocked();
            await firstFrameGate;
          }
        }
      },
      resetAudioOutput,
    });

    await expect(
      runStreamingTurnPipeline({
        ctx: createTestContext(),
        voice,
        sessionId: 'session-reset-on-lookahead-fail',
        transcriptText: 'stop audio on lookahead fail',
        ttsProvider,
        transportProvider,
        mappedTone: { tone: undefined, providerParams: {} },
        runBrain: async (onDelta) => {
          await onDelta('First sentence streams ten frames and blocks on frame one. ');
          await onDelta('Second sentence prefetches and fails immediately.');
          return 'First. Second.';
        },
      }),
    ).rejects.toThrow('lookahead failure resets audio');

    expect(resetAudioOutput).toHaveBeenCalledTimes(1);
    expect(capturedFrames).toBe(1);

    // Releasing the blocked frame must NOT cause any additional frames to be captured.
    releaseFirstFrame();
    await new Promise((r) => setTimeout(r, 20));
    expect(capturedFrames).toBe(1);

    // Normal completion must NOT call resetAudioOutput (would truncate native playout queue).
    const normalReset = vi.fn();
    await runStreamingTurnPipeline({
      ctx: createTestContext(),
      voice,
      sessionId: 'session-normal-no-reset',
      transcriptText: 'normal turn',
      ttsProvider: createMockTTSProvider({
        async *synthesizeStream() {
          yield Uint8Array.from([1, 2, 3]);
        },
      }),
      transportProvider: createMockTransportProvider({
        publishAudio: async () => {},
        resetAudioOutput: normalReset,
      }),
      mappedTone: { tone: undefined, providerParams: {} },
      runBrain: async (onDelta) => {
        await onDelta('A normal completed sentence should not flush the playout queue.');
        return 'A normal completed sentence should not flush the playout queue.';
      },
    });
    expect(normalReset).not.toHaveBeenCalled();
  });

  it('rejects the turn when synthesis rejects with undefined (Promise.reject())', async () => {
    const voice = defineVoice({
      name: 'undefinedSynthRejectVoice',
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

    // 1) Single-sentence synthesis rejecting with `undefined`.
    let singleRejected = false;
    let singleReason: unknown = Symbol('unassigned');
    try {
      await runStreamingTurnPipeline({
        ctx: createTestContext(),
        voice,
        sessionId: 'session-undefined-synth-single',
        transcriptText: 'single undefined synth reject',
        ttsProvider: createMockTTSProvider({
          synthesizeStream() {
            return {
              [Symbol.asyncIterator]() {
                return {
                  next() {
                    return Promise.reject();
                  },
                };
              },
            };
          },
        }),
        transportProvider: createMockTransportProvider(),
        mappedTone: { tone: undefined, providerParams: {} },
        runBrain: async (onDelta) => {
          await onDelta('First sentence triggers a synthesis rejection with undefined.');
          return 'First sentence triggers a synthesis rejection with undefined.';
        },
      });
    } catch (reason) {
      singleRejected = true;
      singleReason = reason;
    }
    expect(singleRejected).toBe(true);
    expect(singleReason).toBeUndefined();

    // 2) Lookahead sentence 2 synthesis rejecting with `undefined` while sentence 1 is blocked.
    let callIndex = 0;
    let blockedEntered!: () => void;
    const blockedReady = new Promise<void>((resolve) => {
      blockedEntered = resolve;
    });
    let releasePublish!: () => void;
    const publishGate = new Promise<void>((resolve) => {
      releasePublish = resolve;
    });

    let lookaheadRejected = false;
    let lookaheadReason: unknown = Symbol('unassigned');
    try {
      await runStreamingTurnPipeline({
        ctx: createTestContext(),
        voice,
        sessionId: 'session-undefined-synth-lookahead',
        transcriptText: 'lookahead undefined synth reject',
        ttsProvider: createMockTTSProvider({
          maxConcurrentSynthesis: 2,
          synthesizeStream(_text: string, _params: unknown, signal?: AbortSignal) {
            const idx = ++callIndex;
            if (idx === 1) {
              return (async function* () {
                yield Uint8Array.from([1, 2]);
                await new Promise<void>((resolve) => {
                  if (signal?.aborted) {
                    resolve();
                    return;
                  }
                  const timer = setTimeout(resolve, 5_000);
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
              })();
            }
            return {
              [Symbol.asyncIterator]() {
                return {
                  async next() {
                    await blockedReady;
                    return Promise.reject();
                  },
                };
              },
            };
          },
        }),
        transportProvider: createMockTransportProvider({
          publishAudio: async () => {
            blockedEntered();
            await publishGate;
          },
        }),
        mappedTone: { tone: undefined, providerParams: {} },
        runBrain: async (onDelta) => {
          await onDelta('First sentence emits audio and parks inside publishAudio. ');
          await onDelta('Second sentence prefetches and rejects with undefined.');
          return 'First. Second.';
        },
      });
    } catch (reason) {
      lookaheadRejected = true;
      lookaheadReason = reason;
    } finally {
      releasePublish();
    }
    expect(lookaheadRejected).toBe(true);
    expect(lookaheadReason).toBeUndefined();
  });

  it('rejects the turn when preprocessForTts rejects with undefined (Promise.reject())', async () => {
    const voice = defineVoice({
      name: 'undefinedPreprocessRejectVoice',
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

    // 1) First sentence preprocessing rejecting with `undefined`.
    let firstRejected = false;
    let firstReason: unknown = Symbol('unassigned');
    try {
      await runStreamingTurnPipeline({
        ctx: createTestContext(),
        voice,
        sessionId: 'session-undefined-preprocess-first',
        transcriptText: 'first undefined preprocess reject',
        ttsProvider: createMockTTSProvider({
          maxConcurrentSynthesis: 2,
          async *synthesizeStream() {
            yield Uint8Array.from([1]);
          },
        }),
        transportProvider: createMockTransportProvider(),
        mappedTone: { tone: undefined, providerParams: {} },
        preprocessForTts: () => Promise.reject(),
        runBrain: async (onDelta) => {
          await onDelta('First sentence triggers a preprocessing rejection with undefined.');
          return 'First sentence triggers a preprocessing rejection with undefined.';
        },
      });
    } catch (reason) {
      firstRejected = true;
      firstReason = reason;
    }
    expect(firstRejected).toBe(true);
    expect(firstReason).toBeUndefined();

    // 2) Lookahead sentence 2 preprocessing rejecting with `undefined` while sentence 1 is blocked.
    let preprocessCalls = 0;
    let blockedEntered!: () => void;
    const blockedReady = new Promise<void>((resolve) => {
      blockedEntered = resolve;
    });
    let releasePublish!: () => void;
    const publishGate = new Promise<void>((resolve) => {
      releasePublish = resolve;
    });

    let secondRejected = false;
    let secondReason: unknown = Symbol('unassigned');
    try {
      await runStreamingTurnPipeline({
        ctx: createTestContext(),
        voice,
        sessionId: 'session-undefined-preprocess-lookahead',
        transcriptText: 'lookahead undefined preprocess reject',
        ttsProvider: createMockTTSProvider({
          maxConcurrentSynthesis: 2,
          async *synthesizeStream(_text: string, _params: unknown, signal?: AbortSignal) {
            yield Uint8Array.from([1]);
            await new Promise<void>((resolve) => {
              if (signal?.aborted) {
                resolve();
                return;
              }
              const timer = setTimeout(resolve, 5_000);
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
          },
        }),
        transportProvider: createMockTransportProvider({
          publishAudio: async () => {
            blockedEntered();
            await publishGate;
          },
        }),
        mappedTone: { tone: undefined, providerParams: {} },
        preprocessForTts: async (text) => {
          preprocessCalls += 1;
          if (preprocessCalls === 1) return text;
          await blockedReady;
          return Promise.reject();
        },
        runBrain: async (onDelta) => {
          await onDelta('First sentence plays and blocks inside publishAudio. ');
          await onDelta('Second sentence fails preprocessing with undefined.');
          return 'First. Second.';
        },
      });
    } catch (reason) {
      secondRejected = true;
      secondReason = reason;
    } finally {
      releasePublish();
    }
    expect(secondRejected).toBe(true);
    expect(secondReason).toBeUndefined();
  });

  it('bounds stalled synthesis cleanup and stalled resetAudioOutput under a single 500 ms teardown deadline', async () => {
    vi.useFakeTimers();
    try {
      const voice = defineVoice({
        name: 'singleTeardownDeadlineVoice',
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

      let callIndex = 0;
      let publishBlocked!: () => void;
      const publishStarted = new Promise<void>((resolve) => {
        publishBlocked = resolve;
      });
      const neverSettlingReset = vi.fn(() => new Promise<void>(() => {}));

      let settled = false;
      let caughtError: unknown;

      const pipelinePromise = runStreamingTurnPipeline({
        ctx: createTestContext(),
        voice,
        sessionId: 'session-single-teardown-deadline',
        transcriptText: 'stalled pump and stalled reset',
        ttsProvider: createMockTTSProvider({
          maxConcurrentSynthesis: 2,
          async *synthesizeStream() {
            const idx = ++callIndex;
            if (idx === 1) {
              yield Uint8Array.from([1, 2, 3]);
              // Intentionally ignore AbortSignal so pump teardown stalls.
              await new Promise<void>(() => {});
              return;
            }
            await publishStarted;
            throw new Error('lookahead stall boom');
          },
        }),
        transportProvider: createMockTransportProvider({
          publishAudio: async () => {
            publishBlocked();
            await new Promise<void>(() => {});
          },
          resetAudioOutput: neverSettlingReset,
        }),
        mappedTone: { tone: undefined, providerParams: {} },
        runBrain: async (onDelta) => {
          await onDelta('First sentence stalls both pump and publish. ');
          await onDelta('Second sentence fails during lookahead.');
          return 'First. Second.';
        },
      }).then(
        () => {
          settled = true;
        },
        (error: unknown) => {
          settled = true;
          caughtError = error;
        },
      );

      // Flush microtasks so lookahead failure enters teardown.
      await vi.advanceTimersByTimeAsync(0);
      expect(neverSettlingReset).toHaveBeenCalledTimes(1);
      expect(settled).toBe(false);

      // Still waiting inside the single 500 ms teardown budget at 499 ms.
      await vi.advanceTimersByTimeAsync(499);
      expect(settled).toBe(false);

      // At 500 ms the single shared deadline expires and rejects immediately (not 1000 ms or 1500 ms).
      await vi.advanceTimersByTimeAsync(1);
      await pipelinePromise;
      expect(settled).toBe(true);
      expect(caughtError).toBeInstanceOf(Error);
      expect((caughtError as Error).message).toBe('lookahead stall boom');

      // Also verify brain failure with a stalled resetAudioOutput settles within 500 ms (not 1000 ms).
      const brainReset = vi.fn(() => new Promise<void>(() => {}));
      let brainSettled = false;
      let brainCaught: unknown;
      const brainPipeline = runStreamingTurnPipeline({
        ctx: createTestContext(),
        voice,
        sessionId: 'session-brain-stalled-reset',
        transcriptText: 'brain failure stalled reset',
        ttsProvider: createMockTTSProvider({
          async *synthesizeStream() {
            yield Uint8Array.from([1]);
          },
        }),
        transportProvider: createMockTransportProvider({
          publishAudio: async () => {},
          resetAudioOutput: brainReset,
        }),
        mappedTone: { tone: undefined, providerParams: {} },
        runBrain: async () => {
          throw new Error('brain boom');
        },
      }).then(
        () => {
          brainSettled = true;
        },
        (error: unknown) => {
          brainSettled = true;
          brainCaught = error;
        },
      );

      await vi.advanceTimersByTimeAsync(0);
      expect(brainReset).toHaveBeenCalledTimes(1);
      expect(brainSettled).toBe(false);

      await vi.advanceTimersByTimeAsync(499);
      expect(brainSettled).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      await brainPipeline;
      expect(brainSettled).toBe(true);
      expect(brainCaught).toBeInstanceOf(Error);
      expect((brainCaught as Error).message).toBe('brain boom');
    } finally {
      vi.useRealTimers();
    }
  });

  it('resets both concurrent transports sharing one AbortSignal while still deduplicating per transport', async () => {
    const voice = defineVoice({
      name: 'sharedSignalTwoTransportsVoice',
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

    const sharedAbort = new AbortController();
    const resetA = vi.fn();
    const resetB = vi.fn();

    let enteredA!: () => void;
    const publishingA = new Promise<void>((resolve) => {
      enteredA = resolve;
    });
    let enteredB!: () => void;
    const publishingB = new Promise<void>((resolve) => {
      enteredB = resolve;
    });
    let releasePublish!: () => void;
    const publishGate = new Promise<void>((resolve) => {
      releasePublish = resolve;
    });

    const transportA = createMockTransportProvider({
      resetAudioOutput: resetA,
      publishAudio: async () => {
        enteredA();
        await publishGate;
      },
    });
    const transportB = createMockTransportProvider({
      resetAudioOutput: resetB,
      publishAudio: async () => {
        enteredB();
        await publishGate;
      },
    });

    const makeTts = () =>
      createMockTTSProvider({
        async *synthesizeStream() {
          yield Uint8Array.from([1, 2, 3]);
        },
      });

    const pipelineA = runStreamingTurnPipeline({
      ctx: createTestContext(),
      voice,
      sessionId: 'session-shared-signal-a',
      transcriptText: 'hello a',
      ttsProvider: makeTts(),
      transportProvider: transportA,
      mappedTone: { tone: undefined, providerParams: {} },
      abortSignal: sharedAbort.signal,
      runBrain: async (onDelta) => {
        await onDelta('First transport speaks a complete sentence.');
        return 'First transport speaks a complete sentence.';
      },
    });

    const pipelineB = runStreamingTurnPipeline({
      ctx: createTestContext(),
      voice,
      sessionId: 'session-shared-signal-b',
      transcriptText: 'hello b',
      ttsProvider: makeTts(),
      transportProvider: transportB,
      mappedTone: { tone: undefined, providerParams: {} },
      abortSignal: sharedAbort.signal,
      runBrain: async (onDelta) => {
        await onDelta('Second transport speaks a complete sentence.');
        return 'Second transport speaks a complete sentence.';
      },
    });

    await Promise.all([publishingA, publishingB]);
    sharedAbort.abort();
    releasePublish();
    await Promise.all([pipelineA, pipelineB]);

    expect([resetA.mock.calls.length, resetB.mock.calls.length]).toEqual([1, 1]);

    // Subsequent reset calls with the same aborted signal remain deduplicated per transport.
    await resetTransportAudioOutput(transportA, sharedAbort.signal);
    await resetTransportAudioOutput(transportB, sharedAbort.signal);
    expect([resetA.mock.calls.length, resetB.mock.calls.length]).toEqual([1, 1]);
  });

  it('does not suppress subsequent resets across sequential turn failures or a later abort on a shared session-long AbortSignal', async () => {
    const voice = defineVoice({
      name: 'sessionSignalFailuresVoice',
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

    const sessionAbort = new AbortController();
    const resetAudioOutput = vi.fn();
    let releaseTurn3Publish!: () => void;
    const turn3PublishGate = new Promise<void>((resolve) => {
      releaseTurn3Publish = resolve;
    });
    let turn3PublishEntered!: () => void;
    const turn3Publishing = new Promise<void>((resolve) => {
      turn3PublishEntered = resolve;
    });
    let blockNextPublish = false;

    const transportProvider = createMockTransportProvider({
      resetAudioOutput,
      publishAudio: async () => {
        if (blockNextPublish) {
          turn3PublishEntered();
          await turn3PublishGate;
        }
      },
    });

    // Turn 1 fails while the shared session signal is NOT aborted.
    await expect(
      runStreamingTurnPipeline({
        ctx: createTestContext(),
        voice,
        sessionId: 'session-long-signal-turn-1',
        transcriptText: 'fail turn 1',
        ttsProvider: createMockTTSProvider({
          async *synthesizeStream() {
            yield Uint8Array.from([1]);
            throw new Error('turn 1 tts failure');
          },
        }),
        transportProvider,
        mappedTone: { tone: undefined, providerParams: {} },
        abortSignal: sessionAbort.signal,
        runBrain: async (onDelta) => {
          await onDelta('Turn one produces a sentence before synthesis fails.');
          return 'Turn one produces a sentence before synthesis fails.';
        },
      }),
    ).rejects.toThrow('turn 1 tts failure');

    expect(resetAudioOutput).toHaveBeenCalledTimes(1);

    // Turn 2 fails on the same transport + same un-aborted session signal -> must reset again.
    await expect(
      runStreamingTurnPipeline({
        ctx: createTestContext(),
        voice,
        sessionId: 'session-long-signal-turn-2',
        transcriptText: 'fail turn 2',
        ttsProvider: createMockTTSProvider({
          async *synthesizeStream() {
            yield Uint8Array.from([2]);
            throw new Error('turn 2 tts failure');
          },
        }),
        transportProvider,
        mappedTone: { tone: undefined, providerParams: {} },
        abortSignal: sessionAbort.signal,
        runBrain: async (onDelta) => {
          await onDelta('Turn two produces a sentence before synthesis fails.');
          return 'Turn two produces a sentence before synthesis fails.';
        },
      }),
    ).rejects.toThrow('turn 2 tts failure');

    expect(resetAudioOutput).toHaveBeenCalledTimes(2);

    // Turn 3 is interrupted by aborting the same session signal -> resets a third time,
    // and deduplicates any further calls for that now-aborted signal.
    blockNextPublish = true;
    const turn3Promise = runStreamingTurnPipeline({
      ctx: createTestContext(),
      voice,
      sessionId: 'session-long-signal-turn-3',
      transcriptText: 'abort turn 3',
      ttsProvider: createMockTTSProvider({
        async *synthesizeStream() {
          yield Uint8Array.from([42]);
        },
      }),
      transportProvider,
      mappedTone: { tone: undefined, providerParams: {} },
      abortSignal: sessionAbort.signal,
      runBrain: async (onDelta) => {
        await onDelta('Turn three starts playing before session abort.');
        return 'Turn three starts playing before session abort.';
      },
    });

    await turn3Publishing;
    sessionAbort.abort();
    releaseTurn3Publish();
    await turn3Promise;

    expect(resetAudioOutput).toHaveBeenCalledTimes(3);
    await resetTransportAudioOutput(transportProvider, sessionAbort.signal);
    expect(resetAudioOutput).toHaveBeenCalledTimes(3);
  });
});
