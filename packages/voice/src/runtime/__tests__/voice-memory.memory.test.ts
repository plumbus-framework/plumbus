import {
  assertBoundedHeapGrowth,
  assertGarbageCollected,
  createTestContext,
  describe,
  expect,
  it,
} from '@plumbus/core/testing';
import { createVoiceSessionBudget } from '../../cost/session-budget.js';
import { defineVoice } from '../../define/defineVoice.js';
import {
  createMockSTTProvider,
  createMockTTSProvider,
  createMockTransportProvider,
} from '../../testing/mock-providers.js';
import { VoiceSessionController } from '../voice-session-controller.js';

const voice = defineVoice({
  name: 'memoryVoice',
  access: {},
  transport: { provider: 'websocket', audioFormat: 'pcm16;rate=16000;channels=1' },
  stt: { provider: 'mock-stt', options: { enableInputNormalization: true, inputGainDb: 3 } },
  tts: { provider: 'mock-tts' },
  brain: {
    async run() {
      return { text: 'hello' };
    },
  },
});

describe('@plumbus/voice Tier 2 memory & GC regressions', () => {
  it('collects VoiceSessionController and attached sentinel after dispose()', async () => {
    await assertGarbageCollected(
      async (sentinel) => {
        const ctx = Object.assign(createTestContext(), { _sentinel: sentinel });
        const controller = new VoiceSessionController({
          voice,
          sessionId: 'voice-gc-session',
          ctx,
          sttProvider: createMockSTTProvider(),
          ttsProvider: createMockTTSProvider(),
          transportProvider: createMockTransportProvider(),
          budget: createVoiceSessionBudget({ maxAudioInputSeconds: 600 }),
          onEvent: async () => {},
        });
        await controller.hello();
        await controller.handleAudioChunk(new Uint8Array(640), 'pcm16;rate=16000;channels=1');
        await controller.bargeIn();
        await controller.dispose();
      },
      { label: 'VoiceSessionController after dispose()' },
    );
  });

  it('bounds heap growth across 1,000 PCM16 audio frames and barge-in cycles', async () => {
    const controller = new VoiceSessionController({
      voice,
      sessionId: 'voice-soak-session',
      ctx: createTestContext(),
      sttProvider: createMockSTTProvider(),
      ttsProvider: createMockTTSProvider(),
      transportProvider: createMockTransportProvider(),
      budget: createVoiceSessionBudget({ maxAudioInputSeconds: 3600 }),
      onEvent: async () => {},
    });
    await controller.hello();
    const frame = new Uint8Array(640); // 20ms @ 16kHz mono PCM16
    frame.fill(0x10);

    try {
      const stats = await assertBoundedHeapGrowth({
        label: 'VoiceSessionController 1000-frame PCM ingest',
        warmup: 50,
        iterations: 1_000,
        maxBytesPerIteration: 4 * 1024,
        fn: async (i) => {
          await controller.handleAudioChunk(frame, 'pcm16;rate=16000;channels=1');
          if (i % 100 === 0) {
            await controller.bargeIn();
          }
        },
      });
      expect(stats.bytesPerIteration).toBeLessThanOrEqual(4 * 1024);
    } finally {
      await controller.dispose();
    }
  });
});
