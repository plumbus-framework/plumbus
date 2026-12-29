import { createProviderRegistry, createTTSProvider } from '@plumbus/voice';
import type { VoiceTtsConfig } from '@plumbus/voice/provider-kit';
import { ELEVENLABS_TTS_REGISTRATION } from '../elevenlabs-tts.js';

export function createElevenProvider(
  voice: Omit<VoiceTtsConfig, 'provider'>,
  elevenLabsClientFactory?: () => unknown,
) {
  return createTTSProvider({
    registry: createProviderRegistry({ tts: { elevenlabs: ELEVENLABS_TTS_REGISTRATION } }),
    providers: {
      providers: {
        elevenlabs: {
          apiKey: 'eleven-key',
          ...(elevenLabsClientFactory
            ? {
                baseUrl: 'https://api.elevenlabs.test',
                options: { elevenLabsClientFactory },
              }
            : {}),
        },
      },
    },
    voiceSlice: { provider: 'elevenlabs', ...voice },
  });
}
