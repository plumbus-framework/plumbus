import { describe, expect, it } from 'vitest';
import {
  CLIENT_AGENT_AUDIO_FORMAT,
  coerceVoiceEvent,
  float32SamplesToPcm16,
  isAgentAudioPublication,
  normalizeBrowserCapturedPcm16,
  parseLiveKitVoiceDataPayload,
  resolveAgentAudioTrackName,
} from '../client/session-helpers.js';

describe('LiveKit client session helpers', () => {
  it('parses JSON data payloads', () => {
    const payload = new TextEncoder().encode(JSON.stringify({ type: 'session.ready' }));
    const parsed = parseLiveKitVoiceDataPayload(payload);
    expect(parsed).toEqual({ type: 'session.ready' });
  });

  it('returns a voice error event for invalid JSON', () => {
    const parsed = parseLiveKitVoiceDataPayload(new Uint8Array([0xff, 0xfe]));
    expect(parsed).toMatchObject({
      type: 'error',
      code: 'voice.invalid_message',
    });
  });

  it('coerces known voice events and passes through opaque objects', () => {
    expect(coerceVoiceEvent({ type: 'stt.final', text: 'hi' })).toEqual({
      type: 'stt.final',
      text: 'hi',
    });
    const opaque = { custom: true };
    expect(coerceVoiceEvent(opaque)).toBe(opaque);
    expect(coerceVoiceEvent(null)).toMatchObject({ type: 'error', code: 'voice.invalid_message' });
  });

  it('resolves agent track names with a default', () => {
    expect(resolveAgentAudioTrackName({})).toBe('agent-voice');
    expect(resolveAgentAudioTrackName({ agentAudioTrackName: 'agent-out' })).toBe('agent-out');
  });

  it('detects agent audio publications', () => {
    expect(isAgentAudioPublication({ trackName: 'agent-voice' }, 'agent-voice')).toBe(true);
    expect(isAgentAudioPublication({ trackName: 'mic' }, 'agent-voice')).toBe(false);
  });

  it('interpolates before quantization and preserves the mono endpoints', () => {
    const samples = new Float32Array([-1, 0, 1, -0.5, 0.5]);
    const pcm = normalizeBrowserCapturedPcm16(samples, 8000);
    expect([...new Int16Array(pcm.buffer)]).toEqual([
      -32767, -18204, -3641, 10922, 25485, 21845, 0, -12743, 1820, 16384,
    ]);
    expect(normalizeBrowserCapturedPcm16(samples, 48000)).toEqual(new Uint8Array([1, 128, 0, 64]));
  });

  it('normalizes captured pcm16 to the client agent format', () => {
    const samples = new Float32Array([0, 0.5, -0.5]);
    const pcm = normalizeBrowserCapturedPcm16(samples, CLIENT_AGENT_AUDIO_FORMAT.sampleRate);
    expect(pcm.byteLength).toBe(samples.length * 2);
    expect(float32SamplesToPcm16(samples).byteLength).toBe(pcm.byteLength);
    expect(CLIENT_AGENT_AUDIO_FORMAT.sampleRate).toBe(16_000);
  });

  it('fuses 48kHz->16kHz resampling and clamps clipping, NaN, and Infinity samples safely', () => {
    const sine48k = new Float32Array(4096);
    for (let index = 0; index < sine48k.length; index += 1) {
      sine48k[index] = Math.sin(index * 0.05) * 0.8;
    }
    const resampled = normalizeBrowserCapturedPcm16(sine48k, 48_000);
    expect(resampled.byteLength).toBe(Math.round((4096 * 16_000) / 48_000) * 2);

    const adversarial = new Float32Array([
      -1.5,
      -1,
      0,
      Number.NaN,
      1,
      1.5,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ]);
    const sameRate = float32SamplesToPcm16(adversarial);
    const sameRateView = new Int16Array(
      sameRate.buffer,
      sameRate.byteOffset,
      sameRate.byteLength / 2,
    );
    expect(Array.from(sameRateView)).toEqual([-32768, -32768, 0, 0, 32767, 32767, 32767, -32768]);

    const resampledAdversarial = normalizeBrowserCapturedPcm16(adversarial, 48_000);
    const resampledView = new Int16Array(
      resampledAdversarial.buffer,
      resampledAdversarial.byteOffset,
      resampledAdversarial.byteLength / 2,
    );
    // 8 input samples -> 3 output frames (pos 0, 3.5, 7):
    // pos 0: -1 -> -32767; pos 3.5: mid(NaN->0, 1) = 0.5 -> 16384; pos 7: -Inf->-1 -> -32767.
    expect(Array.from(resampledView)).toEqual([-32767, 16384, -32767]);

    // Valid samples adjacent to NaN at zero fractional weight must NOT be corrupted to silence.
    const nanAdjacent = new Float32Array([1, Number.NaN, 0.5, Number.NaN, -0.5, Number.NaN, -1]);
    const nanAdjacentOut = normalizeBrowserCapturedPcm16(nanAdjacent, 32_000);
    const nanAdjacentView = new Int16Array(
      nanAdjacentOut.buffer,
      nanAdjacentOut.byteOffset,
      nanAdjacentOut.byteLength / 2,
    );
    expect(Array.from(nanAdjacentView)).toEqual([32767, 16384, -16384, -32767]);

    // Fractional interpolation against NaN treats NaN as 0.
    const nanInterp = new Float32Array([1, Number.NaN, -1]);
    const nanInterpOut = normalizeBrowserCapturedPcm16(nanInterp, 8_000);
    const nanInterpView = new Int16Array(
      nanInterpOut.buffer,
      nanInterpOut.byteOffset,
      nanInterpOut.byteLength / 2,
    );
    expect(Array.from(nanInterpView)).toEqual([32767, 19660, 6553, -6553, -19660, -32767]);

    const emptyResampled = normalizeBrowserCapturedPcm16(new Float32Array(0), 48_000);
    expect(emptyResampled.byteLength).toBe(2);
    expect(Array.from(emptyResampled)).toEqual([0, 0]);
  });
});
