import { EventEmitter } from 'node:events';
import { createTestContext } from '@plumbus/core/testing';
import { defineVoice, runStreamingTurnPipeline } from '@plumbus/voice';
import { createMockTTSProvider } from '@plumbus/voice/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoomTransport } from '../runtime/livekit-agent-worker.js';

const mockState = vi.hoisted(() => ({
  captureCalls: 0,
  clearQueueCalls: 0,
  onCaptureFrame: undefined as ((callIndex: number) => Promise<void> | void) | undefined,
  onPublishTrack: undefined as (() => Promise<void> | void) | undefined,
}));

vi.mock('@livekit/rtc-node', () => {
  class AudioSource {
    sampleRate: number;
    channels: number;
    constructor(sampleRate: number, channels: number) {
      this.sampleRate = sampleRate;
      this.channels = channels;
    }
    async captureFrame() {
      mockState.captureCalls += 1;
      await mockState.onCaptureFrame?.(mockState.captureCalls);
    }
    clearQueue() {
      mockState.clearQueueCalls += 1;
    }
    async close() {}
  }

  class AudioFrame {
    data: Int16Array;
    sampleRate: number;
    channels: number;
    samplesPerChannel: number;
    constructor(data: Int16Array, sampleRate: number, channels: number, samplesPerChannel: number) {
      this.data = data;
      this.sampleRate = sampleRate;
      this.channels = channels;
      this.samplesPerChannel = samplesPerChannel;
    }
  }

  const LocalAudioTrack = {
    createAudioTrack: () => ({
      async close() {},
    }),
  };

  class TrackPublishOptions {}

  class FrameProcessor<T> {
    process(frame: T): T {
      return frame;
    }
  }

  class AudioStream {}

  return {
    AudioSource,
    AudioFrame,
    LocalAudioTrack,
    TrackPublishOptions,
    FrameProcessor,
    AudioStream,
    RoomEvent: {},
    TrackKind: { KIND_AUDIO: 1 },
  };
});

function createFakeRoom() {
  const room = new EventEmitter() as EventEmitter & {
    localParticipant?: { publishTrack: () => Promise<void> };
  };
  room.localParticipant = {
    publishTrack: async () => {
      await mockState.onPublishTrack?.();
    },
  };
  return room;
}

describe('createRoomTransport resetAudioOutput and lookahead failure cancellation', () => {
  beforeEach(() => {
    mockState.captureCalls = 0;
    mockState.clearQueueCalls = 0;
    mockState.onCaptureFrame = undefined;
    mockState.onPublishTrack = undefined;
  });

  it('captures zero additional PCM frames after lookahead failure rejects the turn', async () => {
    let firstCaptureEntered!: () => void;
    const captureStarted = new Promise<void>((resolve) => {
      firstCaptureEntered = resolve;
    });
    let releaseBlockedCapture!: () => void;
    const captureGate = new Promise<void>((resolve) => {
      releaseBlockedCapture = resolve;
    });

    mockState.onCaptureFrame = async (callIndex) => {
      if (callIndex === 1) {
        firstCaptureEntered();
        await captureGate;
      }
    };

    const transport = createRoomTransport(
      createFakeRoom() as never,
      'pcm16;rate=16000;channels=1',
      'agent-voice',
    );

    const voice = defineVoice({
      name: 'livekitLookaheadAbortVoice',
      access: {},
      transport: { provider: 'livekit' },
      stt: { provider: 'mock-stt' },
      tts: { provider: 'mock-tts' },
      brain: {
        async run() {
          return { text: 'unused' };
        },
      },
    });

    let callIndex = 0;
    const ttsProvider = createMockTTSProvider({
      maxConcurrentSynthesis: 2,
      async *synthesizeStream(_text: string, _params: unknown, signal?: AbortSignal) {
        const idx = ++callIndex;
        if (idx === 1) {
          // 10 frames at 16 kHz mono 20 ms/frame (320 samples * 2 bytes = 640 bytes/frame).
          yield new Uint8Array(10 * 640);
          await new Promise<void>((resolve) => {
            if (signal?.aborted) {
              resolve();
              return;
            }
            const timer = setTimeout(resolve, 5_000);
            timer.unref?.();
            signal?.addEventListener(
              'abort',
              () => {
                clearTimeout(timer);
                resolve();
              },
              { once: true },
            );
          });
          return;
        }
        await captureStarted;
        throw new Error('livekit lookahead boom');
      },
    });

    await expect(
      runStreamingTurnPipeline({
        ctx: createTestContext(),
        voice,
        sessionId: 'session-livekit-lookahead-abort',
        transcriptText: 'cancel remaining livekit frames',
        ttsProvider,
        transportProvider: transport,
        mappedTone: { tone: undefined, providerParams: {} },
        runBrain: async (onDelta) => {
          await onDelta('First sentence produces ten PCM frames and blocks on frame one. ');
          await onDelta('Second sentence fails during lookahead synthesis.');
          return 'First. Second.';
        },
      }),
    ).rejects.toThrow('livekit lookahead boom');

    expect(mockState.captureCalls).toBe(1);
    expect(mockState.clearQueueCalls).toBe(1);

    // Unblock frame 1 after rejection: the remaining 9 frames must NOT be captured.
    releaseBlockedCapture();
    await new Promise((r) => setTimeout(r, 25));
    expect(mockState.captureCalls).toBe(1);

    // Subsequent turns still publish cleanly after resetAudioOutput().
    mockState.onCaptureFrame = undefined;
    await transport.publishAudio?.(new Uint8Array(2 * 640));
    expect(mockState.captureCalls).toBe(3);
  });

  it('captures zero frames when resetAudioOutput fires while publishTrack is still pending', async () => {
    let publishTrackEntered!: () => void;
    const trackPending = new Promise<void>((resolve) => {
      publishTrackEntered = resolve;
    });
    let releasePublishTrack!: () => void;
    const publishTrackGate = new Promise<void>((resolve) => {
      releasePublishTrack = resolve;
    });

    mockState.onPublishTrack = async () => {
      publishTrackEntered();
      await publishTrackGate;
    };

    const transport = createRoomTransport(
      createFakeRoom() as never,
      'pcm16;rate=16000;channels=1',
      'agent-voice',
    );

    const publishPromise = transport.publishAudio?.(new Uint8Array(5 * 640));
    await trackPending;

    transport.resetAudioOutput?.();
    releasePublishTrack();
    await publishPromise;

    expect(mockState.captureCalls).toBe(0);
    expect(mockState.clearQueueCalls).toBe(1);
  });
});
