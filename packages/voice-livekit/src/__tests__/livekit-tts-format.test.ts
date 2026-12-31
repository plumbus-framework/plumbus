import { EventEmitter } from 'node:events';
import type { JobContext } from '@livekit/agents';
import { RoomEvent } from '@livekit/rtc-node';
import { ErrorCode } from '@plumbus/core/errors';
import { createTestContext } from '@plumbus/core/testing';
import { createProviderRegistry, defineVoice } from '@plumbus/voice';
import { createMockTTSProvider } from '@plumbus/voice/testing';
import { beforeEach, expect, it, vi } from 'vitest';
import { createVoiceAgentEntry } from '../runtime/livekit-agent-worker.js';
import { joinVoiceRoomSession } from '../runtime/voice-room-worker.js';
import { LIVEKIT_TRANSPORT_REGISTRATION } from '../transport/livekit-transport.js';

const rtc = vi.hoisted(() => ({ source: vi.fn(), capture: vi.fn(), connect: vi.fn() }));

vi.mock('@livekit/rtc-node', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@livekit/rtc-node')>()),
  Room: class extends EventEmitter {
    localParticipant = { async publishTrack() {}, async publishData() {} };
    connect = rtc.connect;
    async disconnect() {}
  },
  AudioSource: class {
    constructor(rate: number, channels: number) {
      rtc.source(rate, channels);
    }
    captureFrame = rtc.capture;
    async close() {}
  },
  LocalAudioTrack: { createAudioTrack: () => ({ async close() {} }) },
}));

beforeEach(() => vi.clearAllMocks());

function setup(provider: string, options: Record<string, unknown> = {}) {
  const voice = defineVoice({
    name: 'assistant',
    access: {},
    transport: { provider: 'livekit', audioFormat: 'pcm16-16k' },
    stt: { provider: 'web-speech' },
    tts: { provider, voiceId: 'voice', options },
    brain: {
      async run() {
        return { text: 'OK' };
      },
    },
  });
  const create = vi.fn(() =>
    createMockTTSProvider({
      async *synthesizeStream() {
        yield Uint8Array.of(1, 0, 2, 0);
      },
    }),
  );
  const registry = createProviderRegistry({
    transport: { livekit: LIVEKIT_TRANSPORT_REGISTRATION },
    tts: {
      [provider]: {
        descriptor: {
          ...createMockTTSProvider().capabilities,
          id: provider,
          knownModels: [],
          voicesSource: 'app-config',
        },
        create,
      },
    },
  });
  const providers = {
    providers: {
      livekit: {
        url: 'wss://livekit.test',
        apiKey: 'key',
        apiSecret: 'secret-for-test-use-only-at-least-32',
      },
      [provider]: { apiKey: 'test' },
    },
  };
  return { voice, registry, providers, create };
}

const cases = [
  { provider: 'openai', options: {}, format: { responseFormat: 'pcm' }, rate: 24000 },
  { provider: 'elevenlabs', options: {}, format: { outputFormat: 'pcm_16000' }, rate: 16000 },
  {
    provider: 'elevenlabs',
    options: { outputFormat: 'pcm_24000' },
    format: { outputFormat: 'pcm_24000' },
    rate: 24000,
  },
  {
    provider: 'elevenlabs',
    options: { sampleRate: 48000 },
    format: { outputFormat: 'pcm_48000' },
    rate: 48000,
  },
];

it.each(cases)('matches $provider at $rate Hz to the single-room PCM source and frames', async ({
  provider,
  options,
  format,
  rate,
}) => {
  const { voice, registry, providers, create } = setup(provider, options);
  const handle = await joinVoiceRoomSession({
    voice,
    registry,
    providers,
    roomName: 'room',
    createExecutionContext: () => createTestContext(),
  });
  try {
    await handle.controller.handleControlMessage({ type: 'tts.speak', text: 'Hello' });
    expect(create).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        options: expect.objectContaining(format),
      }),
    );
    expect(rtc.source).toHaveBeenCalledWith(rate, 1);
    expect(rtc.capture).toHaveBeenCalledWith(
      expect.objectContaining({
        sampleRate: rate,
        channels: 1,
        data: Int16Array.of(1, 2),
      }),
    );
    expect(voice.tts.options).toEqual(options);
  } finally {
    await handle.stop();
  }
});

it.each(cases)('matches $provider at $rate Hz to the dispatched agent track', async ({
  provider,
  options,
  format,
  rate,
}) => {
  const { voice, registry, providers, create } = setup(provider, options);
  const entry = createVoiceAgentEntry({
    voice,
    registry,
    providers,
    createDependencies: () => createTestContext(),
  });
  const room = Object.assign(new EventEmitter(), {
    name: 'room',
    localParticipant: { async publishTrack() {}, async publishData() {} },
  });
  let shutdown: (() => Promise<void>) | undefined;
  await entry.entry({
    room,
    async connect() {},
    async waitForParticipant() {
      return { identity: 'user' };
    },
    addShutdownCallback(callback: () => Promise<void>) {
      shutdown = callback;
    },
  } as unknown as JobContext);
  try {
    room.emit(
      RoomEvent.DataReceived,
      Buffer.from(JSON.stringify({ type: 'tts.speak', text: 'Hello' })),
    );
    await vi.waitFor(() => expect(rtc.capture).toHaveBeenCalledOnce());
    expect(create).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        options: expect.objectContaining(format),
      }),
    );
    expect(rtc.source).toHaveBeenCalledWith(rate, 1);
    expect(rtc.capture).toHaveBeenCalledWith(
      expect.objectContaining({ sampleRate: rate, channels: 1 }),
    );
  } finally {
    await shutdown?.();
  }
});

it.each([
  { provider: 'openai', options: { responseFormat: 'mp3' } },
  { provider: 'openai', options: { responseFormat: 'pcm', sampleRate: 16000 } },
  { provider: 'elevenlabs', options: { outputFormat: 'mp3_44100_128' } },
  { provider: 'elevenlabs', options: { outputFormat: 'pcm_24000', sampleRate: 16000 } },
  { provider: 'elevenlabs', options: { sampleRate: 12345 } },
])('rejects incompatible $provider options $options before joining a room', async ({
  provider,
  options,
}) => {
  const { voice, registry, providers, create } = setup(provider, options);
  await expect(
    joinVoiceRoomSession({
      voice,
      registry,
      providers,
      roomName: 'room',
      createExecutionContext: () => createTestContext(),
    }),
  ).rejects.toMatchObject({ code: ErrorCode.Validation });
  expect(rtc.connect).not.toHaveBeenCalled();
  expect(create).not.toHaveBeenCalled();
});
