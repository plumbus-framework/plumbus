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

  it('matches explicit catalog last-wins precedence for duplicate descriptor IDs with conflicting schemas', () => {
    const firstStt = fakeSttRegistration('dup-stt');
    const secondStt = {
      ...fakeSttRegistration('dup-stt'),
      descriptor: {
        ...fakeSttRegistration('dup-stt').descriptor,
        credentialSchema: [
          {
            field: 'region',
            label: 'Region',
            required: true,
            secret: false,
          },
        ],
      },
    };
    const customBuiltinStt = {
      ...fakeSttRegistration('web-speech'),
      descriptor: {
        ...fakeSttRegistration('web-speech').descriptor,
        credentialSchema: [
          {
            field: 'apiKey',
            label: 'API Key',
            required: true,
            secret: true,
          },
        ],
      },
    };

    const voiceDup = defineVoice({
      name: 'dupVoice',
      access: {},
      transport: { provider: 'websocket' },
      stt: { provider: 'dup-stt' },
      tts: { provider: 'browser-tts' },
      brain: {
        async run() {
          return { text: 'ok' };
        },
      },
    });

    const voiceBuiltin = defineVoice({
      name: 'builtinVoice',
      access: {},
      transport: { provider: 'websocket' },
      stt: { provider: 'web-speech' },
      tts: { provider: 'browser-tts' },
      brain: {
        async run() {
          return { text: 'ok' };
        },
      },
    });

    // Case 1: direct key first, alias with same descriptor.id second -> second (region) wins.
    const directFirstRegistry = createProviderRegistry({
      stt: {
        'dup-stt': firstStt,
        'alias-dup': secondStt,
        'override-builtin': customBuiltinStt,
      },
    });
    const directFirstCatalog = listVoiceProviderCatalog(directFirstRegistry);
    const providersWithOnlyApiKey = {
      providers: { 'dup-stt': { apiKey: 'sk-only' } },
    };

    const implicit1 = validateVoiceProviders({
      voices: [voiceDup, voiceBuiltin],
      providers: providersWithOnlyApiKey,
      registry: directFirstRegistry,
    });
    const explicit1 = validateVoiceProviders({
      voices: [voiceDup, voiceBuiltin],
      providers: providersWithOnlyApiKey,
      registry: directFirstRegistry,
      catalog: directFirstCatalog,
    });
    expect(implicit1).toEqual(explicit1);
    expect(implicit1.ok).toBe(false);
    expect(implicit1.issues).toEqual([
      expect.objectContaining({
        voiceName: 'dupVoice',
        kind: 'stt',
        provider: 'dup-stt',
        field: 'region',
      }),
    ]);

    // Case 2: two aliases (neither key matches descriptor.id) -> second (region) wins.
    const aliasesRegistry = createProviderRegistry({
      stt: {
        'alias-1': firstStt,
        'alias-2': secondStt,
      },
    });
    const aliasesCatalog = listVoiceProviderCatalog(aliasesRegistry);
    const implicit2 = validateVoiceProviders({
      voices: [voiceDup],
      providers: providersWithOnlyApiKey,
      registry: aliasesRegistry,
    });
    const explicit2 = validateVoiceProviders({
      voices: [voiceDup],
      providers: providersWithOnlyApiKey,
      registry: aliasesRegistry,
      catalog: aliasesCatalog,
    });
    expect(implicit2).toEqual(explicit2);
    expect(implicit2.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ provider: 'dup-stt', field: 'package' }),
        expect.objectContaining({ provider: 'dup-stt', field: 'region' }),
      ]),
    );
  });
});
