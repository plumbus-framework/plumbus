import { describe, expect, it } from 'vitest';
import { resamplePcm16 } from '../client/pcm-resample.js';

function makePcm16(values: number[], byteOffset = 0): Uint8Array {
  const backing = new ArrayBuffer(byteOffset + values.length * 2);
  const view = new DataView(backing, byteOffset, values.length * 2);
  for (let index = 0; index < values.length; index += 1) {
    view.setInt16(index * 2, values[index] ?? 0, true);
  }
  return new Uint8Array(backing, byteOffset, values.length * 2);
}

function readInt16(bytes: Uint8Array): number[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out: number[] = [];
  for (let index = 0; index < bytes.byteLength / 2; index += 1) {
    out.push(view.getInt16(index * 2, true));
  }
  return out;
}

describe('client resamplePcm16', () => {
  it('returns the original buffer unchanged when format matches', () => {
    const input = makePcm16([1000, -1000, 2000]);
    const output = resamplePcm16(
      input,
      { sampleRate: 16_000, channels: 1 },
      { sampleRate: 16_000, channels: 1 },
    );
    expect(output).toBe(input);
  });

  it('produces identical output for odd byteOffset and aligned buffers across stereo/mono/multi-channel', () => {
    const stereoValues: number[] = [];
    for (let index = 0; index < 480; index += 1) {
      stereoValues.push(Math.round(Math.sin(index * 0.1) * 20_000));
      stereoValues.push(Math.round(Math.cos(index * 0.1) * 15_000));
    }

    const aligned = makePcm16(stereoValues, 0);
    const misaligned = makePcm16(stereoValues, 1);
    expect(misaligned.byteOffset).toBe(1);

    const outAligned = resamplePcm16(
      aligned,
      { sampleRate: 48_000, channels: 2 },
      { sampleRate: 16_000, channels: 1 },
    );
    const outMisaligned = resamplePcm16(
      misaligned,
      { sampleRate: 48_000, channels: 2 },
      { sampleRate: 16_000, channels: 1 },
    );
    expect(Array.from(outMisaligned)).toEqual(Array.from(outAligned));
    expect(outAligned.byteLength).toBe(Math.round((480 * 16_000) / 48_000) * 2);

    // Mono to stereo upsample with odd offset
    const monoValues = [-32_768, -16_384, 0, 16_384, 32_767];
    const monoAligned = makePcm16(monoValues, 0);
    const monoOdd = makePcm16(monoValues, 3);
    const upAligned = resamplePcm16(
      monoAligned,
      { sampleRate: 16_000, channels: 1 },
      { sampleRate: 32_000, channels: 2 },
    );
    const upOdd = resamplePcm16(
      monoOdd,
      { sampleRate: 16_000, channels: 1 },
      { sampleRate: 32_000, channels: 2 },
    );
    expect(Array.from(upOdd)).toEqual(Array.from(upAligned));
    const upSamples = readInt16(upAligned);
    expect(upSamples[0]).toBe(-32_767);
    expect(upSamples[1]).toBe(-32_767);
    expect(upSamples[upSamples.length - 1]).toBe(32_766);
  });

  it('handles 4-channel downmix, empty buffers, and truncated frames safely', () => {
    const quad = makePcm16([4000, 8000, 12000, 16000, -4000, -8000, -12000, -16000]);
    const mono = resamplePcm16(
      quad,
      { sampleRate: 16_000, channels: 4 },
      { sampleRate: 16_000, channels: 1 },
    );
    const monoSamples = readInt16(mono);
    expect(monoSamples).toHaveLength(2);
    expect(Math.abs((monoSamples[0] ?? 0) - 10_000)).toBeLessThanOrEqual(1);
    expect(Math.abs((monoSamples[1] ?? 0) + 10_000)).toBeLessThanOrEqual(1);

    // Same rate, channel change on empty input -> empty output
    expect(
      resamplePcm16(
        new Uint8Array(0),
        { sampleRate: 16_000, channels: 2 },
        { sampleRate: 16_000, channels: 1 },
      ).byteLength,
    ).toBe(0);

    // Different rate on empty/truncated input -> zero-filled minimum frame
    const emptyResampled = resamplePcm16(
      new Uint8Array(1),
      { sampleRate: 48_000, channels: 2 },
      { sampleRate: 16_000, channels: 1 },
    );
    expect(emptyResampled.byteLength).toBe(2);
    expect(Array.from(emptyResampled)).toEqual([0, 0]);
  });
});
