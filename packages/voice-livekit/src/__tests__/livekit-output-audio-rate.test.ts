import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { createRoomTransport } from '../runtime/livekit-agent-worker.js';

const audioSourceCalls: Array<{ sampleRate: number; channels: number }> = [];
const audioFrameCalls: Array<{ sampleRate: number; channels: number }> = [];

vi.mock('@livekit/rtc-node', () => {
  class AudioSource {
    sampleRate: number;
    channels: number;
    constructor(sampleRate: number, channels: number) {
      this.sampleRate = sampleRate;
      this.channels = channels;
      audioSourceCalls.push({ sampleRate, channels });
    }
    async captureFrame() {}
  }

  class AudioFrame {
    sampleRate: number;
    channels: number;
    constructor(_data: Int16Array, sampleRate: number, channels: number, _samples: number) {
      this.sampleRate = sampleRate;
      this.channels = channels;
      audioFrameCalls.push({ sampleRate, channels });
    }
  }

  function createAudioTrack(_name: string, _source: AudioSource) {
    return {};
  }

  const LocalAudioTrack = { createAudioTrack };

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

describe('createRoomTransport output audio rate', () => {
  it.each([
    { outputAudioFormat: 'pcm16;rate=48000;channels=1', sampleRate: 48000, bytes: 960 },
    { outputAudioFormat: undefined, sampleRate: 16000, bytes: 640 },
  ])('publishes at $sampleRate Hz with output format $outputAudioFormat', async ({
    outputAudioFormat,
    sampleRate,
    bytes,
  }) => {
    audioSourceCalls.length = 0;
    audioFrameCalls.length = 0;

    const room = new EventEmitter() as EventEmitter & {
      localParticipant?: { publishTrack: () => Promise<void> };
    };
    room.localParticipant = { publishTrack: async () => {} };

    const transport = createRoomTransport(
      room as never,
      'pcm16-16k',
      'agent-voice',
      outputAudioFormat,
    );
    for (let i = 0; i < 3; i++) await transport.publishAudio?.(new Uint8Array(bytes));

    expect(audioSourceCalls).toEqual([{ sampleRate, channels: 1 }]);
    expect(audioFrameCalls).toEqual(Array(3).fill({ sampleRate, channels: 1 }));
  });
});
