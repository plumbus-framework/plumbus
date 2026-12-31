import {
  BUILTIN_STT_PROVIDERS,
  BUILTIN_TRANSPORT_PROVIDERS,
  BUILTIN_TTS_PROVIDERS,
} from '../catalog/list-catalog.js';
import { registerVoicePricing } from '../cost/voice-pricing.js';
import type {
  STTProviderCatalogEntry,
  TTSProviderCatalogEntry,
  ValidateVoiceProvidersInput,
  ValidateVoiceProvidersResult,
  VoiceProviderCredentials,
  VoiceProviderValidationIssue,
} from '../types/provider.js';
import type {
  STTProviderCapabilities,
  TransportProviderCapabilities,
} from './base/capabilities.js';
import type {
  STTProviderRegistration,
  TransportProviderRegistration,
  TTSProviderRegistration,
} from './base/provider-registration.js';
import type { STTProvider } from './base/stt-provider.js';
import type { TransportProvider } from './base/transport-provider.js';
import type { TTSProvider } from './base/tts-provider.js';
import { WEB_SPEECH_STT_REGISTRATION } from './stt/web-speech-stt.js';
import { WEBSOCKET_TRANSPORT_REGISTRATION } from './transport/websocket-transport.js';
import { BROWSER_TTS_REGISTRATION } from './tts/browser-tts.js';

export interface CreateProviderRegistryOptions {
  includeBuiltins?: boolean;
  stt?: Record<string, STTProviderRegistration | STTProvider>;
  tts?: Record<string, TTSProviderRegistration | TTSProvider>;
  transport?: Record<string, TransportProviderRegistration | TransportProvider>;
}

export interface VoiceProviderRegistry {
  stt: ReadonlyMap<string, STTProviderRegistration>;
  tts: ReadonlyMap<string, TTSProviderRegistration>;
  transport: ReadonlyMap<string, TransportProviderRegistration>;
}

export function createRegistryResolver(opts: {
  registry?: VoiceProviderRegistry;
  resolveRegistry?: () => Promise<VoiceProviderRegistry>;
}) {
  let registry = opts.registry;
  return async () => {
    if (opts.resolveRegistry) return opts.resolveRegistry();
    registry ??= createProviderRegistry();
    return registry;
  };
}

export function createProviderRegistry(
  options: CreateProviderRegistryOptions = {},
): VoiceProviderRegistry {
  const stt = new Map<string, STTProviderRegistration>();
  const tts = new Map<string, TTSProviderRegistration>();
  const transport = new Map<string, TransportProviderRegistration>();

  if (options.includeBuiltins !== false) {
    stt.set('web-speech', WEB_SPEECH_STT_REGISTRATION);
    tts.set('browser-tts', BROWSER_TTS_REGISTRATION);
    transport.set('websocket', WEBSOCKET_TRANSPORT_REGISTRATION);
  }

  for (const [providerId, provider] of Object.entries(options.stt ?? {})) {
    stt.set(providerId, normalizeSTTRegistration(providerId, provider));
  }
  for (const [providerId, provider] of Object.entries(options.tts ?? {})) {
    tts.set(providerId, normalizeTTSRegistration(providerId, provider));
  }
  for (const [providerId, provider] of Object.entries(options.transport ?? {})) {
    transport.set(providerId, normalizeTransportRegistration(providerId, provider));
  }

  // Seed ledger pricing from every registered add-on (and builtins if they declare any).
  for (const registration of [...stt.values(), ...tts.values(), ...transport.values()]) {
    if (registration.pricing) {
      registerVoicePricing(registration.pricing);
    }
  }

  return { stt, tts, transport };
}

const BUILTIN_TRANSPORT_BY_ID = new Map(
  BUILTIN_TRANSPORT_PROVIDERS.map((provider) => [provider.id, provider]),
);
const BUILTIN_STT_BY_ID = new Map(BUILTIN_STT_PROVIDERS.map((provider) => [provider.id, provider]));
const BUILTIN_TTS_BY_ID = new Map(BUILTIN_TTS_PROVIDERS.map((provider) => [provider.id, provider]));

function buildDescriptorIndex<T extends { id: string }>(
  builtins: ReadonlyMap<string, T>,
  registryMap: ReadonlyMap<string, { descriptor: T }> | undefined,
): ReadonlyMap<string, T> {
  if (!registryMap || registryMap.size === 0) {
    return builtins;
  }
  let index: Map<string, T> | undefined;
  for (const entry of registryMap.values()) {
    const descriptor = entry.descriptor;
    if (builtins.has(descriptor.id)) {
      continue;
    }
    if (!index) {
      index = new Map(builtins);
    }
    index.set(descriptor.id, descriptor);
  }
  return index ?? builtins;
}

export function validateVoiceProviders(
  input: ValidateVoiceProvidersInput,
): ValidateVoiceProvidersResult {
  if (input.voices.length === 0) {
    return { ok: true, issues: [] };
  }

  const issues: VoiceProviderValidationIssue[] = [];
  const providerCredentials = input.providers.providers;
  const registry = input.registry;

  const transportById = input.catalog
    ? new Map(input.catalog.transport.map((provider) => [provider.id, provider]))
    : buildDescriptorIndex(BUILTIN_TRANSPORT_BY_ID, registry?.transport);
  const sttById = input.catalog
    ? new Map(input.catalog.stt.map((provider) => [provider.id, provider]))
    : buildDescriptorIndex(BUILTIN_STT_BY_ID, registry?.stt);
  const ttsById = input.catalog
    ? new Map(input.catalog.tts.map((provider) => [provider.id, provider]))
    : buildDescriptorIndex(BUILTIN_TTS_BY_ID, registry?.tts);

  for (const voice of input.voices) {
    const transportId = voice.transport.provider;
    validateProviderRef(
      voice.name,
      'transport',
      transportId,
      transportById.get(transportId),
      providerCredentials[transportId],
      issues,
      registry?.transport,
    );
    const sttId = voice.stt.provider;
    validateProviderRef(
      voice.name,
      'stt',
      sttId,
      sttById.get(sttId),
      providerCredentials[sttId],
      issues,
      registry?.stt,
    );
    const ttsId = voice.tts.provider;
    validateProviderRef(
      voice.name,
      'tts',
      ttsId,
      ttsById.get(ttsId),
      providerCredentials[ttsId],
      issues,
      registry?.tts,
    );
  }

  return {
    ok: issues.length === 0,
    issues,
  };
}

function validateProviderRef(
  voiceName: string,
  kind: 'transport' | 'stt' | 'tts',
  providerId: string,
  descriptor:
    | TransportProviderCapabilities
    | STTProviderCapabilities
    | TTSProviderCatalogEntry
    | undefined,
  credentials: VoiceProviderCredentials | undefined,
  issues: VoiceProviderValidationIssue[],
  registeredProviders?: ReadonlyMap<string, unknown>,
): void {
  if (!descriptor) {
    issues.push({
      voiceName,
      kind,
      provider: providerId,
      field: 'provider',
      message: `Unknown ${kind} provider "${providerId}" — install the add-on and pass its *_REGISTRATION to createProviderRegistry()`,
    });
    return;
  }

  if (registeredProviders && !registeredProviders.has(providerId)) {
    issues.push({
      voiceName,
      kind,
      provider: providerId,
      field: 'package',
      message: `Provider "${providerId}" is not registered — pass its *_REGISTRATION to createProviderRegistry()`,
    });
  }

  for (const field of descriptor.credentialSchema) {
    if (!field.required) continue;
    const value = credentials?.[field.field as keyof VoiceProviderCredentials];
    if (value === undefined || value === null || value === '') {
      issues.push({
        voiceName,
        kind,
        provider: providerId,
        field: field.field,
        message: `Missing required credential field "${field.field}" for ${providerId}`,
      });
    }
  }
}

function normalizeSTTRegistration(
  providerId: string,
  provider: STTProviderRegistration | STTProvider,
): STTProviderRegistration {
  if ('create' in provider) {
    return provider;
  }

  return {
    descriptor: {
      ...provider.capabilities,
      id: providerId,
      knownModels: [],
    } satisfies STTProviderCatalogEntry,
    create() {
      return provider;
    },
  };
}

function normalizeTTSRegistration(
  providerId: string,
  provider: TTSProviderRegistration | TTSProvider,
): TTSProviderRegistration {
  if ('create' in provider) {
    return provider;
  }

  return {
    descriptor: {
      ...provider.capabilities,
      id: providerId,
      knownModels: [],
      voicesSource: 'app-config',
    } satisfies TTSProviderCatalogEntry,
    create() {
      return provider;
    },
  };
}

function normalizeTransportRegistration(
  providerId: string,
  provider: TransportProviderRegistration | TransportProvider,
): TransportProviderRegistration {
  if ('create' in provider) {
    return provider;
  }

  return {
    descriptor: {
      id: providerId,
      kind: 'transport',
      displayName: providerId,
      credentialSchema: [],
      realtime: true,
      modes: [],
    },
    create() {
      return provider;
    },
  };
}
