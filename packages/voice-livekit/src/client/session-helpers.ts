import type { VoiceEvent } from '@plumbus/voice/provider-kit';
import { agentAudioTrackName } from '../audio-track.js';

export const CLIENT_AGENT_AUDIO_FORMAT = {
  sampleRate: 16_000,
  channels: 1,
  format: 'pcm16' as const,
};

export { DEFAULT_AGENT_AUDIO_TRACK_NAME } from '../audio-track.js';

export function resolveAgentAudioTrackName(metadata: {
  agentAudioTrackName?: string;
  audioTrackName?: string;
}): string {
  return agentAudioTrackName(metadata.agentAudioTrackName ?? metadata.audioTrackName);
}

const textDecoder = new TextDecoder();

export function parseLiveKitVoiceDataPayload(payload: Uint8Array): unknown {
  try {
    return JSON.parse(textDecoder.decode(payload)) as unknown;
  } catch {
    return {
      type: 'error',
      code: 'voice.invalid_message',
      message: 'Expected JSON control frame',
    } satisfies VoiceEvent;
  }
}

export function coerceVoiceEvent(value: unknown): VoiceEvent | Record<string, unknown> {
  if (typeof value !== 'object' || value === null) {
    return { type: 'error', code: 'voice.invalid_message', message: 'Expected JSON object' };
  }

  return value as Record<string, unknown>;
}

export function float32SamplesToPcm16(samples: Float32Array): Uint8Array {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (let index = 0; index < samples.length; index += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[index] ?? 0));
    view.setInt16(index * 2, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
  }
  return bytes;
}

export function normalizeBrowserCapturedPcm16(
  samples: Float32Array,
  sampleRate: number,
): Uint8Array {
  const pcmAtSourceRate = float32SamplesToPcm16(samples);
  if (sampleRate === CLIENT_AGENT_AUDIO_FORMAT.sampleRate) {
    return pcmAtSourceRate;
  }

  // Browser capture is mono. Interpolate the quantized PCM samples, preserving
  // the Float32 rounding and endpoint alignment of the voice resampler.
  const input = new DataView(pcmAtSourceRate.buffer);
  const frames = Math.max(1, samples.length);
  const count = Math.max(
    1,
    Math.round((frames * CLIENT_AGENT_AUDIO_FORMAT.sampleRate) / sampleRate),
  );
  const output = new Uint8Array(count * 2);
  if (!samples.length) return output;
  const view = new DataView(output.buffer);
  const ratio = (frames - 1) / Math.max(1, count - 1);
  for (let i = 0; i < count; i += 1) {
    const position = i * ratio;
    const leftIndex = Math.floor(position);
    const left = input.getInt16(leftIndex * 2, true) / 32_768;
    const right = input.getInt16(Math.min(leftIndex + 1, frames - 1) * 2, true) / 32_768;
    const sample = Math.fround(left + (right - left) * (position - leftIndex));
    view.setInt16(i * 2, Math.round(sample * 32_767), true);
  }
  return output;
}

export function isAgentAudioPublication(
  publication: { trackName?: string },
  agentTrackName: string,
): boolean {
  return publication.trackName === agentTrackName;
}
