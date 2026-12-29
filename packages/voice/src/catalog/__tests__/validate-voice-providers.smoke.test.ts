import { describe, expect, it } from 'vitest';
import { defineVoice } from '../../define/defineVoice.js';
import {
  fakeSttRegistration,
  fakeTtsRegistration,
} from '../../providers/__tests__/fake-registrations.js';
import { createProviderRegistry, validateVoiceProviders } from '../../providers/registry.js';
import { listVoiceProviderCatalog } from '../list-catalog.js';

describe('validateVoiceProviders smoke', () => {
  it('flags missing apiKey when an add-on STT is registered without credentials', () => {
    const voice = defineVoice({
      name: 'sonioxVoice',
      access: {},
      transport: { provider: 'websocket' },
      stt: { provider: 'soniox' },
      tts: { provider: 'browser-tts' },
      brain: {
        async run() {
          return { text: 'ok' };
        },
      },
    });

    const result = validateVoiceProviders({
      voices: [voice],
      providers: {
        providers: {},
      },
      registry: createProviderRegistry({
        stt: { soniox: fakeSttRegistration('soniox') },
      }),
    });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          provider: 'soniox',
          field: 'apiKey',
        }),
      ]),
    );
  });

  it('flags field package when registry lacks an add-on provider', () => {
    const voice = defineVoice({
      name: 'addonVoice',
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

    const result = validateVoiceProviders({
      voices: [voice],
      providers: {
        providers: {
          livekit: {
            url: 'wss://livekit.example.test',
            apiKey: 'lk-key',
            apiSecret: 'lk-secret',
          },
        },
      },
      registry: createProviderRegistry({
        // Descriptor present via fake catalog merge is not enough — transport not registered.
        tts: { 'browser-tts': fakeTtsRegistration('browser-tts') },
      }),
    });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          provider: 'livekit',
          field: 'provider',
          message: expect.stringContaining('createProviderRegistry'),
        }),
      ]),
    );
  });

  it('matches explicit catalog validation across valid, missing-cred, unknown, and mismatched-key registries', () => {
    const validVoice = defineVoice({
      name: 'validVoice',
      access: {},
      transport: { provider: 'websocket' },
      stt: { provider: 'soniox' },
      tts: { provider: 'deepdub' },
      brain: {
        async run() {
          return { text: 'ok' };
        },
      },
    });

    const mismatchedVoice = defineVoice({
      name: 'mismatchedVoice',
      access: {},
      transport: { provider: 'websocket' },
      stt: { provider: 'aliased-stt' },
      tts: { provider: 'unknown-tts' },
      brain: {
        async run() {
          return { text: 'ok' };
        },
      },
    });

    const registry = createProviderRegistry({
      stt: {
        soniox: fakeSttRegistration('soniox'),
        'wrong-key': fakeSttRegistration('aliased-stt'),
      },
      tts: {
        deepdub: fakeTtsRegistration('deepdub'),
      },
    });
    const catalog = listVoiceProviderCatalog(registry);
    const providers = {
      providers: {
        soniox: { apiKey: 'sk-ok' },
        deepdub: { apiKey: 'dd-ok' },
      },
    };

    expect(validateVoiceProviders({ voices: [validVoice], providers, registry })).toEqual(
      validateVoiceProviders({ voices: [validVoice], providers, registry, catalog }),
    );
    expect(validateVoiceProviders({ voices: [validVoice], providers, registry }).ok).toBe(true);

    expect(validateVoiceProviders({ voices: [mismatchedVoice], providers, registry })).toEqual(
      validateVoiceProviders({ voices: [mismatchedVoice], providers, registry, catalog }),
    );
  });
});
