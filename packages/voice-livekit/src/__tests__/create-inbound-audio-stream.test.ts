import { parseNoiseCancellation } from '@plumbus/voice/provider-kit';
import { describe, expect, it, vi } from 'vitest';

const audioStreamMock = vi.fn(
  class MockAudioStream {
    getReader = vi.fn();
  },
);

vi.mock('@livekit/rtc-node', async () => {
  const actual = await vi.importActual<typeof import('@livekit/rtc-node')>('@livekit/rtc-node');
  return {
    ...actual,
    AudioStream: audioStreamMock,
  };
});

vi.mock('../noise-cancellation/resolve-noise-cancellation.js', () => ({
  resolveAgentNoiseCancellationOption: vi.fn(() => ({ moduleId: 'bvc', options: {} })),
}));

describe('createInboundAudioStream', () => {
  it('passes noiseCancellation to AudioStream for agent Krisp config', async () => {
    audioStreamMock.mockReset();

    const { createInboundAudioStream } = await import(
      '../noise-cancellation/create-inbound-audio-stream.js'
    );
    const track = {} as never;
    const config = parseNoiseCancellation({
      placement: 'agent',
      engine: 'krisp',
      model: 'bvc',
    });

    createInboundAudioStream(track, { sampleRate: 16000, channels: 1 }, config);

    expect(audioStreamMock).toHaveBeenCalledWith(track, {
      sampleRate: 16000,
      numChannels: 1,
      noiseCancellation: { moduleId: 'bvc', options: {} },
    });
  });

  it('keeps the worker frame size and forwards exactly the SDK frame view', async () => {
    const { forwardRemoteAudio } = await import(
      '../noise-cancellation/create-inbound-audio-stream.js'
    );
    const data = Int16Array.of(11, 22, 33, 44).subarray(1, 3);
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue({ data });
        controller.close();
      },
    });
    audioStreamMock.mockImplementationOnce(
      class {
        getReader = vi.fn(() => stream.getReader());
      },
    );
    const onAudio = vi.fn();
    await forwardRemoteAudio(
      {} as never,
      { sampleRate: 24000, channels: 1, frameSizeMs: 10 },
      parseNoiseCancellation(undefined),
      onAudio,
    );
    expect(audioStreamMock).toHaveBeenLastCalledWith(
      {},
      expect.objectContaining({ frameSizeMs: 10 }),
    );
    const view = onAudio.mock.calls[0]?.[0];
    expect(view.buffer).toBe(data.buffer);
    expect(view.byteOffset).toBe(data.byteOffset);
    expect(view.byteLength).toBe(data.byteLength);
    expect(onAudio).toHaveBeenCalledWith(new Uint8Array(Int16Array.of(22, 33).buffer));
  });
});
