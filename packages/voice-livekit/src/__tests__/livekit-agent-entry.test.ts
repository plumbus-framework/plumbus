import { EventEmitter } from 'node:events';
import type { JobContext } from '@livekit/agents';
import { ErrorCode, PlumbusError } from '@plumbus/core';
import { createTestContext } from '@plumbus/core/testing';
import { createProviderRegistry, defineVoice, type VoiceSttConfig } from '@plumbus/voice';
import { createMockSTTProvider, createMockTTSProvider } from '@plumbus/voice/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as livekitTransportCost from '../cost/record-livekit-transport.js';
import {
  createVoiceAgentEntry,
  resetVoiceAgentConfigsForTests,
  resolveVoiceAgentConfig,
  startVoiceAgentWorker,
} from '../runtime/livekit-agent-worker.js';
import { LIVEKIT_TRANSPORT_REGISTRATION } from '../transport/livekit-transport.js';
import { createTestAgentRegistry } from './fixtures/seed-cloud-addons.js';

afterEach(() => {
  resetVoiceAgentConfigsForTests();
  vi.restoreAllMocks();
});

function mockJob(metadata: Record<string, string> = {}) {
  const events: string[] = [];
  const published: unknown[] = [];
  const room = Object.assign(new EventEmitter(), {
    name: 'room-session-1',
    localParticipant: {
      async publishData(payload: Uint8Array) {
        published.push(JSON.parse(new TextDecoder().decode(payload)));
      },
    },
  });
  let shutdown: (() => Promise<void>) | undefined;
  const ctx = {
    room,
    async connect() {
      events.push('connect');
    },
    async waitForParticipant() {
      events.push('waitForParticipant');
      return {
        identity: 'user-42',
        metadata: JSON.stringify({ sessionId: room.name, ...metadata }),
        attributes: { tenantId: 'tenant-9' },
      };
    },
    addShutdownCallback(callback: () => Promise<void>) {
      shutdown = callback;
    },
  } as unknown as JobContext;
  return {
    ctx,
    events,
    published,
    stop() {
      expect(shutdown).toBeTypeOf('function');
      return shutdown?.();
    },
  };
}

describe('createVoiceAgentEntry', () => {
  it('connects to the room before waiting for a participant', async () => {
    const job = mockJob({ language: 'he' });
    let capturedSttSlice: VoiceSttConfig | undefined;
    const registry = createProviderRegistry({
      includeBuiltins: false,
      transport: { livekit: LIVEKIT_TRANSPORT_REGISTRATION },
      stt: {
        'mock-stt': {
          descriptor: {
            ...createMockSTTProvider().capabilities,
            knownModels: [],
          },
          create(_credentials, voiceSlice) {
            capturedSttSlice = voiceSlice;
            return createMockSTTProvider();
          },
        },
      },
      tts: {
        'mock-tts': createMockTTSProvider(),
      },
    });
    const voice = defineVoice({
      name: 'assistant',
      access: { roles: ['user'] },
      transport: {
        provider: 'livekit',
        mode: 'continuous',
        audioFormat: 'pcm16;rate=16000;channels=1',
      },
      stt: { provider: 'mock-stt', languages: ['he', 'en'], options: { contextTerms: ['Acme'] } },
      tts: { provider: 'mock-tts', voiceId: 'voice-1', locale: 'he-IL' },
      brain: {
        async run() {
          return { text: 'ok' };
        },
      },
    });
    const entry = createVoiceAgentEntry({
      voice,
      providers: { providers: {} },
      createDependencies: () => createTestContext(),
      registry,
      sessionBudget: { maxUsd: 1 },
    });

    await entry.entry(job.ctx);
    await job.stop();
    expect(job.events.slice(0, 2)).toEqual(['connect', 'waitForParticipant']);
    expect(capturedSttSlice?.languages).toEqual(['he']);
    expect(capturedSttSlice?.options?.contextTerms).toEqual(['Acme']);
    expect(capturedSttSlice?.options?.languageHintsStrict).toBeUndefined();
  });

  it('records LiveKit transport cost on shutdown when projectId is present', async () => {
    const recordTransport = vi
      .spyOn(livekitTransportCost, 'recordLiveKitTransportCost')
      .mockResolvedValue(undefined);
    const job = mockJob({ projectId: 'proj-9' });

    const registry = createProviderRegistry({
      includeBuiltins: false,
      transport: { livekit: LIVEKIT_TRANSPORT_REGISTRATION },
      stt: {
        'mock-stt': createMockSTTProvider(),
      },
      tts: {
        'mock-tts': createMockTTSProvider(),
      },
    });
    const voice = defineVoice({
      name: 'assistant',
      access: { roles: ['user'] },
      transport: {
        provider: 'livekit',
        mode: 'continuous',
        audioFormat: 'pcm16;rate=16000;channels=1',
      },
      stt: { provider: 'mock-stt', languages: ['he'] },
      tts: { provider: 'mock-tts', voiceId: 'voice-1' },
      brain: {
        async run() {
          return { text: 'ok' };
        },
      },
    });
    const entry = createVoiceAgentEntry({
      voice,
      providers: { providers: {} },
      createDependencies: () => createTestContext(),
      registry,
    });

    await entry.entry(job.ctx);
    await job.stop();

    expect(recordTransport).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        sessionId: 'room-session-1',
        costContext: expect.objectContaining({ projectId: 'proj-9' }),
      }),
    );
  });
});

describe('startVoiceAgentWorker', () => {
  const providers = {
    providers: {
      livekit: {
        url: 'wss://livekit.example.test',
        apiKey: 'lk-key',
        apiSecret: 'lk-secret',
      },
      soniox: { apiKey: 'soniox-key' },
      deepdub: { apiKey: 'deepdub-key' },
      openai: { apiKey: 'openai-key' },
    },
  };

  it('throws a structured error when no livekit voice exists', async () => {
    const websocketVoice = defineVoice({
      name: 'text-only',
      access: { roles: ['user'] },
      transport: { provider: 'websocket', mode: 'pushToTalk' },
      stt: { provider: 'openai-realtime', languages: ['en'] },
      tts: { provider: 'openai', voiceId: 'alloy' },
      brain: {
        async run() {
          return { text: 'ok' };
        },
      },
    });

    const startup = startVoiceAgentWorker({
      voices: [websocketVoice],
      providers,
      createDependencies: () => createTestContext(),
    });
    await expect(startup).rejects.toBeInstanceOf(PlumbusError);
    await expect(startup).rejects.toMatchObject({ code: ErrorCode.Validation });
  });

  it('resolves named voices and runs each entry with its own audio format', async () => {
    const registry = createTestAgentRegistry();
    const makeEntry = (name: string, audioFormat: string) =>
      createVoiceAgentEntry({
        voice: defineVoice({
          name,
          access: { roles: ['user'] },
          transport: { provider: 'livekit', mode: 'continuous', audioFormat },
          stt: { provider: 'soniox', languages: ['en'] },
          tts: { provider: 'deepdub', voiceId: 'voice-1' },
          brain: {
            async run() {
              return { text: name };
            },
          },
        }),
        providers,
        createDependencies: () => createTestContext(),
        registry,
      });
    const alpha = makeEntry('alpha', 'pcm16-16k');
    const beta = makeEntry('beta', 'pcm16-24k');

    for (const [name, entry, audioFormat] of [
      ['alpha', alpha, 'pcm16-16k'],
      ['beta', beta, 'pcm16-24k'],
    ] as const) {
      expect(resolveVoiceAgentConfig(name).voice.name).toBe(name);
      const job = mockJob();
      await entry.entry(job.ctx);
      await job.stop();
      expect(job.published).toContainEqual(
        expect.objectContaining({ type: 'session.hello', audioFormat }),
      );
    }
  });
});
