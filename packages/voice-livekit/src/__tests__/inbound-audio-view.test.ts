import { EventEmitter } from 'node:events';
import { createProviderRegistry, createTransportProvider } from '@plumbus/voice';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LIVEKIT_TRANSPORT_REGISTRATION } from '../index.js';
import type { LiveKitTransportProvider } from '../types.js';

const sdk = vi.hoisted(() => ({
  room: undefined as EventEmitter | undefined,
  frames: [] as Array<{ data: Int16Array; sampleRate: number; channels: number }>,
}));

vi.mock('@livekit/rtc-node', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@livekit/rtc-node')>();
  return {
    ...actual,
    Room: class extends EventEmitter {
      localParticipant = { publishTrack: vi.fn(async () => {}) };
      constructor() {
        super();
        sdk.room = this;
      }
      connect = vi.fn(async () => {});
      disconnect = vi.fn(async () => {});
    },
    AudioSource: class {
      close = vi.fn(async () => {});
    },
    LocalAudioTrack: { createAudioTrack: () => ({ close: vi.fn(async () => {}) }) },
    AudioStream: class {
      getReader() {
        let index = 0;
        return {
          async read() {
            if (index >= sdk.frames.length) {
              return { done: true, value: undefined };
            }
            const value = sdk.frames[index];
            index += 1;
            return { done: false, value };
          },
          async cancel() {},
          releaseLock() {},
        };
      }
    },
  };
});

describe('LiveKit inbound audio zero-copy view', () => {
  beforeEach(() => {
    sdk.room = undefined;
    sdk.frames = [];
  });

  it('forwards inbound Int16Array frames as zero-copy Uint8Array views preserving byteOffset and byteLength', async () => {
    const backing = new ArrayBuffer(20);
    const full = new Int16Array(backing);
    full.set([99, 99, 1000, -2000, 3000, -4000, 99, 99, 99, 99]);
    // Subarray starting at byteOffset = 4, byteLength = 8 (4 int16 samples)
    const slice = new Int16Array(backing, 4, 4);
    sdk.frames = [{ data: slice, sampleRate: 16_000, channels: 1 }];

    const received: Uint8Array[] = [];
    const provider = createTransportProvider({
      registry: createProviderRegistry({ transport: { livekit: LIVEKIT_TRANSPORT_REGISTRATION } }),
      providers: {
        providers: {
          livekit: {
            url: 'wss://livekit.example.test',
            apiKey: 'test-key',
            apiSecret: 'test-secret',
          },
        },
      },
      voiceSlice: { provider: 'livekit' },
    }) as LiveKitTransportProvider;

    await provider.connectWorker({
      voiceName: 'zero-copy',
      room: 'zero-copy-room',
      identity: 'worker',
      onAudio: (chunk) => {
        received.push(chunk);
      },
    });

    const { RoomEvent, TrackKind } = await import('@livekit/rtc-node');
    sdk.room?.emit(RoomEvent.TrackSubscribed, { kind: TrackKind.KIND_AUDIO, sid: 'track-1' });

    await vi.waitFor(() => expect(received).toHaveLength(1));

    const chunk = received[0];
    if (!chunk) {
      throw new Error('Expected inbound audio chunk');
    }
    expect(chunk.buffer).toBe(backing);
    expect(chunk.byteOffset).toBe(4);
    expect(chunk.byteLength).toBe(8);
    expect(Array.from(new Int16Array(chunk.buffer, chunk.byteOffset, 4))).toEqual([
      1000, -2000, 3000, -4000,
    ]);

    await provider.disconnect();
  });
});
