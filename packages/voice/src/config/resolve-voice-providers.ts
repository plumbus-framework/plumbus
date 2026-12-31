import type { VoiceProvidersConfig } from '../types/provider.js';

/**
 * Resolves credentials for **builtin** voice providers only
 * (`websocket`, `web-speech`, `browser-tts`).
 * Cloud/vendor credentials come from each `@plumbus/voice-*` package
 * (or explicit `voice.providers` / `app/voice/registry.ts`).
 */
export function resolveVoiceProvidersFromEnv(
  config: { voice?: { providers?: VoiceProvidersConfig['providers'] } } = {},
): VoiceProvidersConfig {
  const configured = config.voice?.providers ?? {};

  return {
    providers: {
      websocket: configured.websocket ?? {},
      'web-speech': configured['web-speech'] ?? {},
      'browser-tts': configured['browser-tts'] ?? {},
      ...configured,
    },
  };
}
