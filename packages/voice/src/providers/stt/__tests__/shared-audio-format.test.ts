import { describe, expect, it } from 'vitest';
import { estimateAudioSeconds, parseAudioFormat } from '../shared.js';

describe('parseAudioFormat and estimateAudioSeconds', () => {
  it('parses standard PCM and non-PCM formats and returns frozen cached descriptors', () => {
    const defaultInfo = parseAudioFormat(undefined);
    expect(defaultInfo).toEqual({
      encoding: 'unknown',
      sampleRate: 16_000,
      channels: 1,
      bytesPerSecond: 32_000,
    });
    expect(Object.isFrozen(defaultInfo)).toBe(true);
    expect(parseAudioFormat('')).toBe(defaultInfo);

    const pcm16k = parseAudioFormat('pcm16;rate=16000;channels=1');
    expect(pcm16k).toEqual({
      encoding: 'pcm16',
      sampleRate: 16_000,
      channels: 1,
      bytesPerSecond: 32_000,
    });
    expect(Object.isFrozen(pcm16k)).toBe(true);
    expect(parseAudioFormat('pcm16;rate=16000;channels=1')).toBe(pcm16k);

    const pcm48kStereo = parseAudioFormat('PCM16;rate=48000;channels=2');
    expect(pcm48kStereo).toEqual({
      encoding: 'pcm16',
      sampleRate: 48_000,
      channels: 2,
      bytesPerSecond: 192_000,
    });

    const webm = parseAudioFormat('audio/webm');
    expect(webm).toEqual({
      encoding: 'unknown',
      sampleRate: 16_000,
      channels: 1,
      bytesPerSecond: 32_000,
    });

    expect(
      estimateAudioSeconds({
        chunk: new Uint8Array(640),
        contentType: 'pcm16;rate=16000;channels=1',
      }),
    ).toBeCloseTo(0.02);
  });

  it('bounds cache size at 64 entries under >100 distinct malformed and varying strings', () => {
    const firstKey = 'pcm16;rate=16000;channels=1;variant=0';
    const firstParsed = parseAudioFormat(firstKey);
    expect(parseAudioFormat(firstKey)).toBe(firstParsed);

    for (let index = 1; index <= 120; index += 1) {
      const malformed =
        index % 3 === 0
          ? `garbage;rate=0;channels=-${index};id=${index}`
          : index % 3 === 1
            ? `audio/pcm;rate=${8000 + index};channels=abc;id=${index}`
            : `audio/unknown;rate=notanumber;channels=0;id=${index}`;
      const info = parseAudioFormat(malformed);
      expect(Object.isFrozen(info)).toBe(true);
      expect(info.sampleRate).toBeGreaterThan(0);
      expect(info.channels).toBeGreaterThan(0);
      expect(info.bytesPerSecond).toBeGreaterThan(0);
    }

    // Because the cache is bounded to 64 entries, the original firstKey was evicted
    // and re-parsing produces an equal but freshly frozen object.
    const reparsedFirst = parseAudioFormat(firstKey);
    expect(reparsedFirst).toEqual(firstParsed);
    expect(reparsedFirst).not.toBe(firstParsed);
    expect(Object.isFrozen(reparsedFirst)).toBe(true);
  });
});
