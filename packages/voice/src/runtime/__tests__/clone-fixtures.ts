import type { TTSProviderRegistration } from '../../providers/base/provider-registration.js';
import { createProviderRegistry } from '../../providers/registry.js';
import type { VoiceCloneProvider } from '../../types/clone.js';

export const SAMPLE_LIMIT = 10_000;
const CLONE_CAPABILITIES = {
  supported: true as const,
  readiness: 'immediate' as const,
  supportsPersistedCreate: true as const,
  supportsInstantReference: true,
  maxSampleBytes: SAMPLE_LIMIT,
  requiresGender: false,
  requiresLocale: false,
  supportsRecompute: false,
  supportsDelete: true as const,
  supportsList: true as const,
  supportsGet: true as const,
};

export function cloneImpl(overrides: Partial<VoiceCloneProvider> = {}): VoiceCloneProvider {
  return {
    providerId: 'fake-clone',
    capabilities: CLONE_CAPABILITIES,
    async create() {
      return { id: 'v1', providerId: 'fake-clone', displayName: 'v1', status: 'ready' };
    },
    async get() {
      return null;
    },
    async list() {
      return { voices: [] };
    },
    async delete() {},
    async waitUntilReady(id) {
      return { id, providerId: 'fake-clone', displayName: id, status: 'ready' };
    },
    ...overrides,
  };
}

export function cloneRegistry(impl = cloneImpl()) {
  const registration: TTSProviderRegistration = {
    descriptor: {
      id: 'fake-clone',
      kind: 'tts',
      displayName: 'Fake',
      credentialSchema: [],
      hosting: 'cloud',
      execution: 'server',
      streaming: true,
      toneSupport: 'none',
      deliveryAxes: [],
      deliveryMode: 'none',
      knownModels: [],
    },
    create() {
      return { capabilities: this.descriptor, mapDeliveryTone: () => ({}) };
    },
    clone: {
      capabilities: CLONE_CAPABILITIES,
      create: () => impl,
      async synthesizeWithVoiceReference(_c, input) {
        return new TextEncoder().encode(input.text);
      },
    },
  };
  return createProviderRegistry({ includeBuiltins: false, tts: { 'fake-clone': registration } });
}
