/** Frame provider PCM into bounded LiveKit captures without changing audio samples. */
import { AudioFrame } from '@livekit/rtc-node';
import { ErrorCode, PlumbusError } from '@plumbus/core/errors';
import { z } from '@plumbus/core/zod';

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
const EMPTY_BYTES = new Uint8Array(0);

export function createPcmAudioPublisher(
  format: { sampleRate: number; channels: number },
  capture: (frame: AudioFrame) => Promise<void>,
) {
  const parsed = z
    .object({
      sampleRate: z.number().int().positive().max(384000),
      channels: z.number().int().positive().max(32),
    })
    .safeParse(format);
  if (!parsed.success) throw new PlumbusError(ErrorCode.Validation, 'Invalid PCM output format');
  const bytesPerSampleFrame = 2 * format.channels;
  const maxSamplesPerChannel = Math.max(1, Math.floor(format.sampleRate / 50));
  const maxFrameBytes = maxSamplesPerChannel * bytesPerSampleFrame;
  let remainder: Uint8Array = EMPTY_BYTES;
  let queue = Promise.resolve();
  let generation = 0;
  return {
    publish(audio: Uint8Array): Promise<void> {
      if (audio.byteLength === 0) return queue;
      // Defensive copy so callers mutating `audio` (including Node Buffers where
      // `.slice()` aliases backing memory) before `queue` drains cannot corrupt output.
      const incoming = new Uint8Array(audio);
      const current = generation;
      const task = queue.then(async () => {
        if (current !== generation) return;
        let bytes: Uint8Array;
        if (remainder.byteLength === 0) {
          bytes = incoming;
        } else {
          bytes = new Uint8Array(remainder.byteLength + incoming.byteLength);
          bytes.set(remainder);
          bytes.set(incoming, remainder.byteLength);
        }
        const completeBytes = bytes.byteLength - (bytes.byteLength % bytesPerSampleFrame);
        remainder =
          completeBytes < bytes.byteLength
            ? new Uint8Array(bytes.subarray(completeBytes))
            : EMPTY_BYTES;
        if (completeBytes === 0) return;

        const baseOffset = bytes.byteOffset;
        const srcBuffer = bytes.buffer;
        if (IS_LITTLE_ENDIAN && (baseOffset & 1) === 0) {
          const completeSamples = completeBytes >>> 1;
          const maxInterleavedSamples = maxSamplesPerChannel * format.channels;
          const src16 = new Int16Array(srcBuffer, baseOffset, completeSamples);
          for (
            let sampleOffset = 0;
            sampleOffset < completeSamples;
            sampleOffset += maxInterleavedSamples
          ) {
            if (current !== generation) return;
            const endSample = Math.min(sampleOffset + maxInterleavedSamples, completeSamples);
            // rtc-node marshals data.buffer from offset zero; each frame must own its exact buffer.
            const data = new Int16Array(endSample - sampleOffset);
            data.set(src16.subarray(sampleOffset, endSample));
            await capture(
              new AudioFrame(
                data,
                format.sampleRate,
                format.channels,
                data.length / format.channels,
              ),
            );
          }
          return;
        }

        for (let byteOffset = 0; byteOffset < completeBytes; byteOffset += maxFrameBytes) {
          if (current !== generation) return;
          const endByte = Math.min(byteOffset + maxFrameBytes, completeBytes);
          const frameByteLength = endByte - byteOffset;
          // rtc-node marshals data.buffer from offset zero; each frame must own its exact buffer.
          let data: Int16Array;
          if (IS_LITTLE_ENDIAN) {
            data = new Int16Array(srcBuffer.slice(baseOffset + byteOffset, baseOffset + endByte));
          } else {
            const view = new DataView(srcBuffer, baseOffset + byteOffset, frameByteLength);
            const sampleCount = frameByteLength >>> 1;
            data = new Int16Array(sampleCount);
            for (let i = 0; i < sampleCount; i += 1) {
              data[i] = view.getInt16(i * 2, true);
            }
          }
          await capture(
            new AudioFrame(data, format.sampleRate, format.channels, data.length / format.channels),
          );
        }
      });
      queue = task.catch(() => {});
      return task;
    },
    reset(): void {
      generation += 1;
      remainder = EMPTY_BYTES;
    },
  };
}
