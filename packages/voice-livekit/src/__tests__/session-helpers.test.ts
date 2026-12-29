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
    expect(coerceVoiceEvent({ custom: true })).toEqual({ custom: true });
  });

  it('resolves agent track names with a default', () => {
    expect(resolveAgentAudioTrackName({})).toBe('agent-voice');
    expect(resolveAgentAudioTrackName({ agentAudioTrackName: 'agent-out' })).toBe('agent-out');
  });

  it('detects agent audio publications', () => {
    expect(isAgentAudioPublication({ trackName: 'agent-voice' }, 'agent-voice')).toBe(true);
    expect(isAgentAudioPublication({ trackName: 'mic' }, 'agent-voice')).toBe(false);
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
    expect(resampledView.length).toBeGreaterThan(0);
    for (const sample of resampledView) {
      expect(sample).toBeGreaterThanOrEqual(-32768);
      expect(sample).toBeLessThanOrEqual(32767);
    }

    const emptyResampled = normalizeBrowserCapturedPcm16(new Float32Array(0), 48_000);
    expect(emptyResampled.byteLength).toBe(2);
    expect(Array.from(emptyResampled)).toEqual([0, 0]);
  });
});
