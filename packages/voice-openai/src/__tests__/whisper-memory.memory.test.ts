import {
  assertBoundedHeapGrowth,
  assertGarbageCollected,
  describe,
  expect,
  it,
  vi,
} from '@plumbus/core/testing';
import { createProviderRegistry, createSTTProvider } from '@plumbus/voice';
import { OPENAI_WHISPER_STT_REGISTRATION } from '../openai-whisper-stt.js';

function createWhisperProvider() {
  const create = vi.fn(async () => ({ text: 'ok' }));
  const clientFactory = vi.fn(() => ({
    audio: {
      transcriptions: { create },
      speech: {
        create: async () => {
          throw new Error('unused');
        },
      },
    },
  }));
  const registry = createProviderRegistry({
    stt: { 'openai-whisper': OPENAI_WHISPER_STT_REGISTRATION },
  });
  return createSTTProvider({
    registry,
    providers: {
      providers: {
        'openai-whisper': {
          apiKey: 'openai-key',
          baseUrl: 'https://api.openai.test/v1',
          options: { openaiClientFactory: clientFactory },
        },
      },
    },
    voiceSlice: {
      provider: 'openai-whisper',
      model: 'whisper-1',
      languages: ['en'],
    },
  });
}

describe('@plumbus/voice-openai Tier 2 memory & GC regressions', () => {
  it('releases buffered PCM audio chunks after finalize() and disconnect()', async () => {
    const provider = createWhisperProvider();
    await provider.connect({
      sessionId: 'whisper-gc',
      onTranscript() {},
    });

    await assertGarbageCollected(
      async (sentinel) => {
        provider.sendAudio?.({
          chunk: sentinel.payload,
          contentType: 'pcm16;rate=16000;channels=1',
        });
        await provider.finalize?.();
      },
      { label: 'Whisper audio chunk buffer after finalize()' },
    );

    await provider.disconnect?.();
  });

  it('bounds heap growth across 200 multi-turn Whisper finalize cycles', async () => {
    const provider = createWhisperProvider();
    await provider.connect({
      sessionId: 'whisper-soak',
      onTranscript() {},
    });

    try {
      const stats = await assertBoundedHeapGrowth({
        label: 'Whisper multi-turn soak',
        warmup: 10,
        iterations: 200,
        maxBytesPerIteration: 8 * 1024,
        fn: async () => {
          provider.sendAudio?.({
            chunk: new Uint8Array(8_192),
            contentType: 'pcm16;rate=16000;channels=1',
          });
          const res = await provider.finalize?.();
          expect(res?.final).toBe(true);
        },
      });
      expect(stats.bytesPerIteration).toBeLessThanOrEqual(8 * 1024);
    } finally {
      await provider.disconnect?.();
    }
  });
});
