import { EventEmitter } from 'node:events';
import type { JobContext } from '@livekit/agents';
import { TrackKind } from '@livekit/rtc-node';
import { createTestContext } from '@plumbus/core/testing';
import { createProviderRegistry, defineVoice, VoiceSessionController } from '@plumbus/voice';
import { createMockSTTProvider, createMockTTSProvider } from '@plumbus/voice/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';

const inboundStreams = vi.hoisted(() => [] as unknown[]);

vi.mock('../noise-cancellation/create-inbound-audio-stream.js', () => ({
  createInboundAudioStream: vi.fn((track: unknown) => {
    inboundStreams.push(track);
    return {
      cancel: async () => {},
      getReader: () => ({
        read: async () => ({ done: true, value: undefined }),
        cancel: async () => {},
        releaseLock: () => {},
      }),
    };
  }),
}));

const { createVoiceAgentEntry } = await import('../runtime/livekit-agent-worker.js');
const { LIVEKIT_TRANSPORT_REGISTRATION } = await import('../transport/livekit-transport.js');

async function startEntry() {
  const registry = createProviderRegistry({
    includeBuiltins: false,
    transport: { livekit: LIVEKIT_TRANSPORT_REGISTRATION },
    stt: { 'mock-stt': createMockSTTProvider() },
    tts: { 'mock-tts': createMockTTSProvider() },
  });
  const voice = defineVoice({
    name: 'assistant',
    access: { roles: ['user'] },
    transport: { provider: 'livekit', mode: 'continuous', audioFormat: 'pcm16-16k' },
    stt: { provider: 'mock-stt', languages: ['en'] },
    tts: { provider: 'mock-tts', voiceId: 'voice-1' },
    brain: {
      async run() {
        return { text: 'ok' };
      },
    },
  });
  const room = new EventEmitter() as EventEmitter & {
    name?: string;
    localParticipant?: { publishData: () => Promise<void> };
  };
  room.name = 'shared-room';
  room.localParticipant = { publishData: async () => {} };
  const ctx = {
    room,
    async connect() {},
    async waitForParticipant() {
      return { identity: 'user-a', metadata: JSON.stringify({ sessionId: 's-1' }) };
    },
    addShutdownCallback() {},
  } as unknown as JobContext;
  const entry = createVoiceAgentEntry({
    voice,
    providers: { providers: {} },
    createDependencies: () => createTestContext(),
    registry,
  });
  await entry.entry(ctx);
  return room;
}

const control = (payload: Record<string, unknown>) =>
  new TextEncoder().encode(JSON.stringify(payload));
const audioTrack = (sid: string) => ({ kind: TrackKind.KIND_AUDIO, sid });

describe('LiveKit agent participant binding', () => {
  afterEach(() => {
    inboundStreams.length = 0;
    vi.restoreAllMocks();
  });

  it('processes data packets from the session participant and from the server', async () => {
    const handle = vi
      .spyOn(VoiceSessionController.prototype, 'handleControlMessage')
      .mockResolvedValue(undefined);
    const room = await startEntry();

    room.emit('dataReceived', control({ type: 'ptt.down' }), { identity: 'user-a' });
    room.emit('dataReceived', control({ type: 'ptt.up' }));

    await vi.waitFor(() => expect(handle).toHaveBeenCalledTimes(2));
    expect(handle).toHaveBeenNthCalledWith(1, { type: 'ptt.down' });
    expect(handle).toHaveBeenNthCalledWith(2, { type: 'ptt.up' });
  });

  it('drops data packets from another participant in the room', async () => {
    const handle = vi
      .spyOn(VoiceSessionController.prototype, 'handleControlMessage')
      .mockResolvedValue(undefined);
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {});
    const room = await startEntry();

    room.emit('dataReceived', control({ type: 'ptt.up', transcript: 'x' }), { identity: 'user-b' });
    room.emit('dataReceived', control({ type: 'ptt.up', transcript: 'y' }), { identity: 'user-b' });
    room.emit('dataReceived', control({ type: 'ptt.down' }), { identity: 'user-a' });

    await vi.waitFor(() => expect(handle).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(handle).toHaveBeenCalledTimes(1);
    expect(handle).toHaveBeenCalledWith({ type: 'ptt.down' });
    expect(debug).toHaveBeenCalledTimes(1);
    expect(debug.mock.calls[0]?.[1]).toMatchObject({ sender: 'user-b', participant: 'user-a' });
  });

  it('forwards audio only from the session participant', async () => {
    vi.spyOn(console, 'debug').mockImplementation(() => {});
    const room = await startEntry();
    const own = audioTrack('TR_own');

    room.emit('trackSubscribed', audioTrack('TR_other'), {}, { identity: 'user-b' });
    room.emit('trackSubscribed', audioTrack('TR_unknown'), {}, undefined);
    room.emit('trackSubscribed', own, {}, { identity: 'user-a' });

    expect(inboundStreams).toEqual([own]);
  });
});
