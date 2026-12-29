import { createProviderRegistry, createTTSProvider } from '@plumbus/voice';
import { describe, expect, it } from 'vitest';
import { SONIOX_TTS_REGISTRATION } from '../soniox-tts.js';

const apiKey = process.env.SONIOX_API_KEY;
const live = process.env.VOICE_LIVE_TEST === '1' && Boolean(apiKey);

describe.runIf(live)('Soniox TTS live smoke', () => {
  it('streams pcm audio for a short phrase when configured', async () => {
    const registry = createProviderRegistry({
      tts: { soniox: SONIOX_TTS_REGISTRATION },
    });
    const provider = createTTSProvider({
      registry,
      providers: { providers: { soniox: { apiKey } } },
      voiceSlice: {
        provider: 'soniox',
        model: 'tts-rt-v1',
        voiceId: 'Adrian',
        locale: 'en-US',
        options: { format: 'pcm_s16le', sampleRate: 16_000 },
      },
    });

    const chunks: Uint8Array[] = [];
    for await (const chunk of provider.synthesizeStream(
      'Hello from Soniox live smoke.',
      provider.mapDeliveryTone({}),
    )) {
      if (chunk.byteLength > 0) {
        chunks.push(chunk);
      }
    }

    expect(chunks.length).toBeGreaterThan(0);
  }, 30_000);
});
