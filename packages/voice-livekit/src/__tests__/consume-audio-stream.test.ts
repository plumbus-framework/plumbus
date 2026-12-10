import type { AudioFrame, AudioStream } from '@livekit/rtc-node';
import { describe, expect, it, vi } from 'vitest';
import { consumeAudioStream } from '../runtime/consume-audio-stream.js';

describe('consumeAudioStream abort teardown', () => {
  it('cancels the underlying AudioStream reader when AbortSignal fires', async () => {
    const cancelSpy = vi.fn();
    let enqueueFrame!: (frame: AudioFrame) => void;
    const readable = new ReadableStream<AudioFrame>({
      start(controller) {
        enqueueFrame = (frame) => controller.enqueue(frame);
      },
      cancel: cancelSpy,
    });

    const abortController = new AbortController();
    const received: AudioFrame[] = [];
    const run = consumeAudioStream(
      readable as unknown as AudioStream,
      (frame) => {
        received.push(frame);
        abortController.abort();
      },
      abortController.signal,
    );

    enqueueFrame({ data: new Int16Array([1, 2]), sampleRate: 16_000, channels: 1 } as AudioFrame);
    await run;

    expect(received).toHaveLength(1);
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(readable.locked).toBe(false);
  });
});
