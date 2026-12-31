import { createHash } from 'node:crypto';
import { ErrorCode, PlumbusError } from '@plumbus/core/errors';
import type {
  VoiceCatalogSource,
  VoiceModelOption,
  VoicePersonaOption,
  VoiceProviderOptionsResult,
  VoiceProvidersConfig,
} from '../types/provider.js';
import type {
  STTProviderRegistration,
  TTSProviderRegistration,
  VoiceCatalogFetch,
} from '../providers/base/provider-registration.js';
import type { VoiceProviderRegistry } from '../providers/registry.js';
import { createProviderRegistry } from '../providers/registry.js';

const MAX_PROVIDER_OPTIONS_CACHE_ENTRIES = 256;

const providerOptionsCache = new Map<
  string,
  {
    expiresAt: number;
    value: VoiceProviderOptionsResult;
  }
>();
// Sound lower bound: always <= min(expiresAt) across all entries in providerOptionsCache.
let earliestProviderOptionsExpiry = Infinity;

/** Clears the in-process provider options cache. */
export function clearVoiceProviderOptionsCache(): void {
  providerOptionsCache.clear();
  earliestProviderOptionsExpiry = Infinity;
}

export interface FetchVoiceProviderOptionsArgs {
  kind: 'stt' | 'tts';
  providerId: string;
  providers: VoiceProvidersConfig;
  registry?: VoiceProviderRegistry;
  fetcher?: VoiceCatalogFetch;
  ttlMs?: number;
  modelId?: string;
}

export async function fetchVoiceProviderOptions(
  args: FetchVoiceProviderOptionsArgs,
): Promise<VoiceProviderOptionsResult> {
  const ttlMs = args.ttlMs ?? 10 * 60 * 1_000;
  const registry = args.registry ?? createProviderRegistry();
  const credentials = args.providers.providers[args.providerId] ?? {};
  const cacheKey = createCacheKey(args, credentials);
  const now = Date.now();
  const cached = providerOptionsCache.get(cacheKey);

  if (cached) {
    if (cached.expiresAt > now) {
      // Refresh LRU recency.
      providerOptionsCache.delete(cacheKey);
      providerOptionsCache.set(cacheKey, cached);
      return {
        ...cached.value,
        cached: true,
      };
    }
    providerOptionsCache.delete(cacheKey);
    if (providerOptionsCache.size === 0) {
      earliestProviderOptionsExpiry = Infinity;
    }
  }

  const result =
    args.kind === 'stt'
      ? await fetchSttProviderOptions(args, registry.stt.get(args.providerId), credentials)
      : await fetchTtsProviderOptions(args, registry.tts.get(args.providerId), credentials);

  const writeTime = Date.now();
  if (providerOptionsCache.size >= MAX_PROVIDER_OPTIONS_CACHE_ENTRIES) {
    if (earliestProviderOptionsExpiry <= writeTime) {
      let nextEarliest = Infinity;
      for (const [key, entry] of providerOptionsCache) {
        if (entry.expiresAt <= writeTime) {
          providerOptionsCache.delete(key);
        } else if (entry.expiresAt < nextEarliest) {
          nextEarliest = entry.expiresAt;
        }
      }
      earliestProviderOptionsExpiry = nextEarliest;
    }
    while (providerOptionsCache.size >= MAX_PROVIDER_OPTIONS_CACHE_ENTRIES) {
      const oldestKey = providerOptionsCache.keys().next().value;
      if (oldestKey === undefined) break;
      providerOptionsCache.delete(oldestKey);
    }
  }

  const expiresAt = writeTime + ttlMs;
  if (providerOptionsCache.size === 0) {
    earliestProviderOptionsExpiry = Infinity;
  }
  providerOptionsCache.set(cacheKey, {
    expiresAt,
    value: result,
  });
  if (expiresAt < earliestProviderOptionsExpiry) {
    earliestProviderOptionsExpiry = expiresAt;
  }

  return result;
}

function createCacheKey(
  args: FetchVoiceProviderOptionsArgs,
  credentials: VoiceProvidersConfig['providers'][string],
): string {
  return [
    args.kind,
    args.providerId,
    args.modelId ?? '',
    credentials.baseUrl ?? '',
    hashCredential(credentials.apiKey),
  ].join(':');
}

async function fetchSttProviderOptions(
  args: FetchVoiceProviderOptionsArgs,
  registration: STTProviderRegistration | undefined,
  credentials: VoiceProvidersConfig['providers'][string],
): Promise<VoiceProviderOptionsResult> {
  if (!registration) {
    throw new PlumbusError(
      ErrorCode.NotFound,
      `Voice stt provider "${args.providerId}" is not registered — pass its *_REGISTRATION to createProviderRegistry()`,
      {
        providerId: args.providerId,
        kind: args.kind,
      },
    );
  }

  const fallback = {
    providerId: args.providerId,
    kind: 'stt' as const,
    models: [...registration.descriptor.knownModels],
    voices: [] satisfies VoicePersonaOption[],
    source: 'static' as VoiceCatalogSource,
    partial: false,
  };

  if (!registration.listModels || !credentials.apiKey) {
    return fallback;
  }

  try {
    const models = await registration.listModels(credentials, { fetcher: args.fetcher });
    return {
      ...fallback,
      models: cloneModels(models),
      source: 'live-api',
    };
  } catch (error) {
    return {
      ...fallback,
      partial: true,
      error: error instanceof Error ? error.message : 'Unknown STT catalog error',
    };
  }
}

async function fetchTtsProviderOptions(
  args: FetchVoiceProviderOptionsArgs,
  registration: TTSProviderRegistration | undefined,
  credentials: VoiceProvidersConfig['providers'][string],
): Promise<VoiceProviderOptionsResult> {
  if (!registration) {
    throw new PlumbusError(
      ErrorCode.NotFound,
      `Voice tts provider "${args.providerId}" is not registered — pass its *_REGISTRATION to createProviderRegistry()`,
      {
        providerId: args.providerId,
        kind: args.kind,
      },
    );
  }

  const fallback = {
    providerId: args.providerId,
    kind: 'tts' as const,
    models: [...registration.descriptor.knownModels],
    voices: [...(registration.descriptor.knownVoices ?? [])],
    source: registration.descriptor.voicesSource ?? 'static',
    partial: false,
  };

  if (!credentials.apiKey) {
    return {
      ...fallback,
      source:
        fallback.voices.length > 0 ? 'static' : (registration.descriptor.voicesSource ?? 'static'),
    };
  }

  try {
    const [models, voices] = await Promise.all([
      registration.listModels
        ? registration.listModels(credentials, { fetcher: args.fetcher })
        : Promise.resolve(fallback.models),
      registration.listVoices
        ? registration.listVoices(credentials, args.modelId, { fetcher: args.fetcher })
        : Promise.resolve(fallback.voices),
    ]);

    const source: VoiceCatalogSource =
      registration.listModels || registration.listVoices ? 'live-api' : 'static';

    return {
      providerId: args.providerId,
      kind: 'tts',
      models: cloneModels(models),
      voices: cloneVoices(voices),
      source,
      partial: false,
    };
  } catch (error) {
    return {
      ...fallback,
      partial: true,
      error: error instanceof Error ? error.message : 'Unknown TTS catalog error',
    };
  }
}

function hashCredential(value: string | undefined): string {
  if (!value) {
    return '';
  }
  return createHash('sha1').update(value).digest('hex');
}

function cloneModels(models: readonly VoiceModelOption[]): VoiceModelOption[] {
  return models.map((model) => ({ ...model }));
}

function cloneVoices(voices: readonly VoicePersonaOption[]): VoicePersonaOption[] {
  return voices.map((voice) => ({
    ...voice,
    metadata: voice.metadata ? { ...voice.metadata } : undefined,
  }));
}
