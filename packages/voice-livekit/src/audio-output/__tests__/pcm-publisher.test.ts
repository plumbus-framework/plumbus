import { describe, expect, it } from 'vitest';
import { createPcmAudioPublisher } from '../index.js';

describe('LiveKit PCM output framing', () => {
  it.each([
    16000, 48000,
  ])('never hands the native queue a multi-second frame (%i Hz)', async (sampleRate) => {
    const original = Int16Array.from({ length: sampleRate * 3 }, (_, i) => (i % 60000) - 30000);
    const received: number[] = [];
    const publisher = createPcmAudioPublisher({ sampleRate, channels: 1 }, async (frame) => {
      // Real AudioSource capture can hang when one frame exceeds its queue capacity.
      expect(frame.samplesPerChannel / frame.sampleRate).toBeLessThanOrEqual(0.02);
      expect(frame.data.byteOffset).toBe(0);
      expect(frame.data.buffer.byteLength).toBe(frame.data.byteLength);
      // Match rtc-node's native pointer marshalling, which starts at buffer offset zero.
      received.push(
        ...new Int16Array(frame.data.buffer, 0, frame.samplesPerChannel * frame.channels),
      );
    });
    await publisher.publish(new Uint8Array(original.buffer));
    expect(Int16Array.from(received)).toEqual(original);
  });
  it('preserves channel alignment and byte order across odd network boundaries and concurrent writes', async () => {
    const samples = new Int16Array([256, -200, 32767, -32768, 40, 50]);
    const bytes = new Uint8Array(samples.buffer);
    const received: number[] = [];
    const publisher = createPcmAudioPublisher({ sampleRate: 48000, channels: 2 }, async (frame) => {
      expect(frame.samplesPerChannel).toBe(frame.data.length / 2);
      received.push(...frame.data);
    });
    await Promise.all([
      publisher.publish(bytes.subarray(0, 3)),
      publisher.publish(bytes.subarray(3, 7)),
      publisher.publish(bytes.subarray(7)),
    ]);
    expect(Int16Array.from(received)).toEqual(samples);
  });
  it('discards partial samples from a disconnected stream', async () => {
    const received: number[] = [];
    const publisher = createPcmAudioPublisher({ sampleRate: 16000, channels: 1 }, async (frame) => {
      received.push(...frame.data);
    });
    await publisher.publish(new Uint8Array([123]));
    publisher.reset();
    await publisher.publish(new Uint8Array([1, 0]));
    expect(received).toEqual([1]);
  });
  it('handles odd byteOffset slices and isolates caller mutations after publish()', async () => {
    const samples = Int16Array.from({ length: 640 }, (_, i) => ((i * 97) % 60000) - 30000);
    const rawBytes = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
    const backing = new Uint8Array(rawBytes.byteLength + 3);
    backing.fill(0x77);
    backing.set(rawBytes, 1);
    const oddSlice = backing.subarray(1, 1 + rawBytes.byteLength);
    expect(oddSlice.byteOffset % 2).toBe(1);

    const received: number[] = [];
    const publisher = createPcmAudioPublisher({ sampleRate: 16000, channels: 1 }, async (frame) => {
      expect(frame.data.byteOffset).toBe(0);
      expect(frame.data.buffer.byteLength).toBe(frame.data.byteLength);
      received.push(...frame.data);
    });

    const pending = publisher.publish(oddSlice);
    // Mutate caller buffer immediately after publish() — must not corrupt queued audio.
    oddSlice.fill(0);
    await pending;
    expect(Int16Array.from(received)).toEqual(samples);
  });
  it('isolates Node Buffer mutations for both queued frames and trailing remainder bytes', async () => {
    const samples = new Int16Array([1024, -2048, 3072, -4096]);
    const fullBytes = Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength);
    // Split mid-sample (5 bytes + 3 bytes) so chunk 1 has both complete frames and a trailing remainder byte.
    const firstBuf = Buffer.from(fullBytes.subarray(0, 5));
    const secondBuf = Buffer.from(fullBytes.subarray(5));

    const received: number[] = [];
    let releaseFirstCapture!: () => void;
    const captureGate = new Promise<void>((resolve) => {
      releaseFirstCapture = resolve;
    });
    let captureCount = 0;

    const publisher = createPcmAudioPublisher({ sampleRate: 16000, channels: 1 }, async (frame) => {
      captureCount += 1;
      if (captureCount === 1) {
        await captureGate;
      }
      received.push(...frame.data);
    });

    const p1 = publisher.publish(firstBuf);
    const p2 = publisher.publish(secondBuf);
    // Mutate both Node Buffers immediately (Buffer.prototype.slice() would have aliased this memory).
    firstBuf.fill(0);
    secondBuf.fill(0);
    releaseFirstCapture();
    await Promise.all([p1, p2]);
    expect(Int16Array.from(received)).toEqual(samples);
  });
});
