import { createProviderRegistry, createTTSProvider } from '@plumbus/voice';
import { describe, expect, it } from 'vitest';
import { DEEPDUB_TTS_REGISTRATION } from '../deepdub-tts.js';

const apiKey = process.env.DEEPDUB_API_KEY;
const voiceId = process.env.DEEPDUB_VOICE_ID;
const live = process.env.VOICE_LIVE_TEST === '1' && Boolean(apiKey && voiceId);

describe.runIf(live)('Deepdub TTS live smoke', () => {
  it('synthesizes a short utterance when configured', async () => {
    const registry = createProviderRegistry({
      tts: { deepdub: DEEPDUB_TTS_REGISTRATION },
    });
    const provider = createTTSProvider({
      registry,
      providers: { providers: { deepdub: { apiKey } } },
      // Plumbus default model is dd-etts-3.3. Cost key deepdub-phantom-x is
      // ledger-only — never pass it as tts.model.
      voiceSlice: {
        provider: 'deepdub',
        model: process.env.DEEPDUB_MODEL ?? 'dd-etts-3.3',
        voiceId,
        locale: process.env.DEEPDUB_LOCALE ?? 'en-US',
      },
    });

    const chunks: Uint8Array[] = [];
    for await (const chunk of provider.synthesizeStream?.(
      'Hello world',
      provider.mapDeliveryTone({}),
    ) ?? []) {
      chunks.push(chunk);
    }
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks.reduce((n, c) => n + c.byteLength, 0)).toBeGreaterThan(0);
  }, 60_000);
});
