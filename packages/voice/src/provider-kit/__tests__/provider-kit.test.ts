import { describe, expect, it } from 'vitest';
import * as kit from '../index.js';

const EXPECTED_RUNTIME_EXPORTS = [
  'Deferred',
  'NoiseCancellationEngine',
  'NoiseCancellationModel',
  'NoiseCancellationPlacement',
  'assertCloneSampleWithinLimit',
  'assertExclusiveNoiseCancellation',
  'assertOkResponse',
  'concatAudioChunks',
  'createVoiceSessionBudget',
  'decodeBase64Audio',
  'decodeHexAudio',
  'estimateAudioSeconds',
  'fetchCatalogJson',
  'fileExtensionForContentType',
  'getVoiceModelOption',
  'httpToWebSocketUrl',
  'joinUrl',
  'normalizeVoiceList',
  'parseAudioFormat',
  'parseNoiseCancellation',
  'readNoiseCancellationFromTransportOptions',
  'readOption',
  'readResponseChunks',
  'readResponseError',
  'resolveHttpBaseUrl',
  'resolveRuntimeFetch',
  'resolveRuntimeWebSocketFactory',
  'resolveTtsFetch',
  'resolveTtsWebSocketFactory',
  'resolveWebSocketUrl',
  'roundMetric',
  'serializeNoiseCancellation',
  'socketMessageToString',
  'toBase64',
  'toBlob',
  'toBlobPart',
  'toVendorAudioFormat',
  'wrapPcm16AsWav',
] as const;

describe('provider-kit barrel', () => {
  it('exposes the expected runtime symbols without vendor descriptors', () => {
    expect(Object.keys(kit).sort()).toEqual([...EXPECTED_RUNTIME_EXPORTS]);
  });

  it('has no undefined runtime exports', () => {
    const values = Object.values(kit);
    expect(values.length).toBe(EXPECTED_RUNTIME_EXPORTS.length);
    for (const value of values) {
      expect(value).not.toBeUndefined();
    }
  });

  it('decodeBase64Audio and decodeHexAudio return isolated ArrayBuffers (never shared pool slabs)', () => {
    const b64 = kit.decodeBase64Audio(Buffer.from([1, 2, 3, 4]).toString('base64'));
    expect(Array.from(b64)).toEqual([1, 2, 3, 4]);
    expect(b64.byteOffset).toBe(0);
    expect(b64.buffer.byteLength).toBe(4);

    const hex = kit.decodeHexAudio('0a0b0c');
    expect(Array.from(hex)).toEqual([10, 11, 12]);
    expect(hex.byteOffset).toBe(0);
    expect(hex.buffer.byteLength).toBe(3);

    const large = Buffer.alloc(16_384, 0x5a);
    const largeB64 = kit.decodeBase64Audio(large.toString('base64'));
    expect(largeB64.byteLength).toBe(16_384);
    expect(largeB64.byteOffset).toBe(0);
    expect(largeB64.buffer.byteLength).toBe(16_384);
    expect(largeB64[0]).toBe(0x5a);
    expect(largeB64[16_383]).toBe(0x5a);

    const largeHex = kit.decodeHexAudio(large.toString('hex'));
    expect(largeHex.byteLength).toBe(16_384);
    expect(largeHex.byteOffset).toBe(0);
    expect(largeHex.buffer.byteLength).toBe(16_384);
    expect(largeHex[0]).toBe(0x5a);

    expect(kit.decodeBase64Audio('').byteLength).toBe(0);
    expect(kit.decodeHexAudio('').byteLength).toBe(0);

    const whitespaceB64 = kit.decodeBase64Audio('  AQID  ');
    expect(Array.from(whitespaceB64)).toEqual([1, 2, 3]);
    expect(whitespaceB64.byteOffset).toBe(0);
    expect(whitespaceB64.buffer.byteLength).toBe(3);

    const malformedHex = kit.decodeHexAudio('0azz0b');
    expect(Array.from(malformedHex)).toEqual([10]);
    expect(malformedHex.byteOffset).toBe(0);
    expect(malformedHex.buffer.byteLength).toBe(1);
  });
});
