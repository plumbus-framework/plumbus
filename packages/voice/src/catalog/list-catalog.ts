import { deepFreeze } from '../internal/deep-freeze.js';
import type {
  VoiceProviderCatalog,
  VoiceStackSuggestion,
  STTProviderCatalogEntry,
  TTSProviderCatalogEntry,
} from '../types/provider.js';
import { WEB_SPEECH_STT_REGISTRATION } from '../providers/stt/web-speech-stt.js';
import { BROWSER_TTS_REGISTRATION } from '../providers/tts/browser-tts.js';
import { WEBSOCKET_TRANSPORT_REGISTRATION } from '../providers/transport/websocket-transport.js';
import type { VoiceProviderRegistry } from '../providers/registry.js';

export const BUILTIN_TRANSPORT_PROVIDERS = deepFreeze([
  WEBSOCKET_TRANSPORT_REGISTRATION.descriptor,
]);

export const BUILTIN_STT_PROVIDERS: readonly STTProviderCatalogEntry[] = deepFreeze([
  WEB_SPEECH_STT_REGISTRATION.descriptor,
]);

export const BUILTIN_TTS_PROVIDERS: readonly TTSProviderCatalogEntry[] = deepFreeze([
  BROWSER_TTS_REGISTRATION.descriptor,
]);

const STATIC_VOICE_PROVIDER_CATALOG: VoiceProviderCatalog = deepFreeze({
  transport: [...BUILTIN_TRANSPORT_PROVIDERS],
  stt: [...BUILTIN_STT_PROVIDERS],
  tts: [...BUILTIN_TTS_PROVIDERS],
});

const VOICE_STACK_SUGGESTIONS: readonly VoiceStackSuggestion[] = deepFreeze([
  {
    id: 'browser-dev',
    transport: 'websocket',
    stt: 'web-speech',
    tts: 'browser-tts',
    useCase: 'Chrome desktop dev with zero cloud keys',
  },
  {
    id: 'fully-local-browser',
    transport: 'websocket',
    stt: 'web-speech',
    tts: 'browser-tts',
    useCase: 'Zero-cloud browser-local development',
  },
]);

const BUILTIN_TRANSPORT_IDS = new Set(BUILTIN_TRANSPORT_PROVIDERS.map((b) => b.id));
const BUILTIN_STT_IDS = new Set(BUILTIN_STT_PROVIDERS.map((b) => b.id));
const BUILTIN_TTS_IDS = new Set(BUILTIN_TTS_PROVIDERS.map((b) => b.id));

interface CachedCatalogEntry {
  transportSize: number;
  sttSize: number;
  ttsSize: number;
  catalog: VoiceProviderCatalog;
}

const catalogCache = new WeakMap<VoiceProviderRegistry, CachedCatalogEntry>();

/** Built-in catalog only. Pass a registry to include installed add-on descriptors. */
export function listVoiceProviderCatalog(registry?: VoiceProviderRegistry): VoiceProviderCatalog {
  if (!registry) {
    return STATIC_VOICE_PROVIDER_CATALOG;
  }

  const cached = catalogCache.get(registry);
  if (
    cached &&
    cached.transportSize === registry.transport.size &&
    cached.sttSize === registry.stt.size &&
    cached.ttsSize === registry.tts.size
  ) {
    return cached.catalog;
  }

  const transport = [...BUILTIN_TRANSPORT_PROVIDERS];
  for (const entry of registry.transport.values()) {
    if (!BUILTIN_TRANSPORT_IDS.has(entry.descriptor.id)) {
      transport.push(entry.descriptor);
    }
  }
  const stt = [...BUILTIN_STT_PROVIDERS];
  for (const entry of registry.stt.values()) {
    if (!BUILTIN_STT_IDS.has(entry.descriptor.id)) {
      stt.push(entry.descriptor);
    }
  }
  const tts = [...BUILTIN_TTS_PROVIDERS];
  for (const entry of registry.tts.values()) {
    const descriptor = entry.descriptor;
    if (BUILTIN_TTS_IDS.has(descriptor.id)) continue;
    tts.push(entry.clone ? { ...descriptor, clone: entry.clone.capabilities } : descriptor);
  }

  const catalog = deepFreeze({ transport, stt, tts });
  catalogCache.set(registry, {
    transportSize: registry.transport.size,
    sttSize: registry.stt.size,
    ttsSize: registry.tts.size,
    catalog,
  });
  return catalog;
}

export function suggestVoiceStacks(): readonly VoiceStackSuggestion[] {
  return VOICE_STACK_SUGGESTIONS;
}
