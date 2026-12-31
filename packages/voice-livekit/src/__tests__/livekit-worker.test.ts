import { createTestContext } from '@plumbus/core/testing';
import { defineVoice } from '@plumbus/voice';
import { describe, expect, it } from 'vitest';
import { startVoiceWorker } from '../index.js';

describe('startVoiceWorker', () => {
  it('requires an explicit registry', async () => {
    const voice = defineVoice({
      name: 'lkVoice',
      access: {},
      transport: { provider: 'livekit' },
      stt: { provider: 'web-speech' },
      tts: { provider: 'browser-tts' },
      brain: {
        async run() {
          return { text: 'ok' };
        },
      },
    });

    await expect(
      startVoiceWorker({
        voices: [voice],
        providers: { providers: {} },
        createExecutionContext: () => createTestContext(),
      }),
    ).rejects.toThrow(/LiveKit room session requires an explicit registry/);
  });
});
