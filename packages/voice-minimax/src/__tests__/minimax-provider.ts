import { createProviderRegistry, createTTSProvider } from '@plumbus/voice';
import type { VoiceTtsConfig } from '@plumbus/voice/provider-kit';
import { MINIMAX_TTS_REGISTRATION } from '../minimax-tts.js';

export function createMiniMaxProvider(
  voice: Omit<VoiceTtsConfig, 'provider'>,
  credentialsOptions?: Record<string, unknown>,
) {
  return createTTSProvider({
    registry: createProviderRegistry({ tts: { minimax: MINIMAX_TTS_REGISTRATION } }),
    providers: {
      providers: {
        minimax: {
          apiKey: 'minimax-key',
          baseUrl: 'https://api.minimax.test',
          options: credentialsOptions,
        },
      },
    },
    voiceSlice: {
      provider: 'minimax',
      model: 'speech-2.8-turbo',
      voiceId: 'voice-1',
      ...voice,
    },
  });
}
