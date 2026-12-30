import type { VoiceEvent } from '@plumbus/voice/provider-kit';

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

export const CLIENT_AGENT_AUDIO_FORMAT = {
  sampleRate: 16_000,
  channels: 1,
  format: 'pcm16' as const,
};

export const DEFAULT_AGENT_AUDIO_TRACK_NAME = 'agent-voice';

/** Identity `joinVoiceRoomSession()` joins with; set by server-minted tokens only. */
export function roomWorkerAgentIdentity(voiceName: string): string {
  return `voice-agent:${voiceName}`;
}

const VOICE_EVENT_TYPES = new Set<VoiceEvent['type']>([
  'session.hello',
  'session.ready',
  'stt.partial',
  'stt.final',
  'agent.state',
  'agent.tone',
  'assistant.delta',
  'tts.speak',
  'turn.started',
  'turn.completed',
  'turn.interrupted',
  'turn.failed',
  'error',
]);

export function resolveAgentAudioTrackName(metadata: {
  agentAudioTrackName?: string;
  audioTrackName?: string;
}): string {
  const configured = metadata.agentAudioTrackName ?? metadata.audioTrackName;
  return typeof configured === 'string' && configured.length > 0
    ? configured
    : DEFAULT_AGENT_AUDIO_TRACK_NAME;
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

  const type = (value as { type?: unknown }).type;
  if (typeof type === 'string' && VOICE_EVENT_TYPES.has(type as VoiceEvent['type'])) {
    return value as VoiceEvent;
  }

  return value as Record<string, unknown>;
}

export function float32SamplesToPcm16(samples: Float32Array): Uint8Array {
  const len = samples.length;
  if (IS_LITTLE_ENDIAN) {
    const out = new Int16Array(len);
    for (let index = 0; index < len; index += 1) {
      const sample = samples[index] ?? 0;
      out[index] =
        sample >= 1
          ? 0x7fff
          : sample <= -1
            ? -0x8000
            : sample < 0
              ? (sample * 0x8000) | 0
              : (sample * 0x7fff) | 0;
    }
    return new Uint8Array(out.buffer);
  }

  const bytes = new Uint8Array(len * 2);
  const view = new DataView(bytes.buffer);
  for (let index = 0; index < len; index += 1) {
    const sample = samples[index] ?? 0;
    const clamped = sample > 1 ? 1 : sample < -1 ? -1 : sample;
    view.setInt16(index * 2, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
  }
  return bytes;
}

export function normalizeBrowserCapturedPcm16(
  samples: Float32Array,
  sampleRate: number,
): Uint8Array {
  const targetRate = CLIENT_AGENT_AUDIO_FORMAT.sampleRate;
  if (sampleRate === targetRate) {
    return float32SamplesToPcm16(samples);
  }

  const len = samples.length;
  const frameCount = len > 1 ? len : 1;
  const outputFrames = Math.max(1, Math.round((frameCount * targetRate) / sampleRate));
  if (len === 0) {
    return new Uint8Array(outputFrames * 2);
  }

  const ratio = (frameCount - 1) / Math.max(1, outputFrames - 1);
  const lastIndex = len - 1;

  if (IS_LITTLE_ENDIAN) {
    const out = new Int16Array(outputFrames);
    for (let outFrame = 0; outFrame < outputFrames; outFrame += 1) {
      const pos = outFrame * ratio;
      const leftIndex = pos | 0;
      const rightIndex = leftIndex < lastIndex ? leftIndex + 1 : lastIndex;
      const rawLeft = samples[leftIndex] ?? 0;
      const left = Number.isNaN(rawLeft) ? 0 : rawLeft > 1 ? 1 : rawLeft < -1 ? -1 : rawLeft;
      const rawRight = samples[rightIndex] ?? 0;
      const right = Number.isNaN(rawRight) ? 0 : rawRight > 1 ? 1 : rawRight < -1 ? -1 : rawRight;
      const v = left + (right - left) * (pos - leftIndex);
      out[outFrame] =
        v >= 1 ? 32_767 : v <= -1 ? -32_767 : (v * 32_767 + (v >= 0 ? 0.5 : -0.5)) | 0;
    }
    return new Uint8Array(out.buffer);
  }

  const bytes = new Uint8Array(outputFrames * 2);
  const view = new DataView(bytes.buffer);
  for (let outFrame = 0; outFrame < outputFrames; outFrame += 1) {
    const pos = outFrame * ratio;
    const leftIndex = pos | 0;
    const rightIndex = leftIndex < lastIndex ? leftIndex + 1 : lastIndex;
    const rawLeft = samples[leftIndex] ?? 0;
    const left = Number.isNaN(rawLeft) ? 0 : rawLeft > 1 ? 1 : rawLeft < -1 ? -1 : rawLeft;
    const rawRight = samples[rightIndex] ?? 0;
    const right = Number.isNaN(rawRight) ? 0 : rawRight > 1 ? 1 : rawRight < -1 ? -1 : rawRight;
    const v = left + (right - left) * (pos - leftIndex);
    const quantized =
      v >= 1 ? 32_767 : v <= -1 ? -32_767 : (v * 32_767 + (v >= 0 ? 0.5 : -0.5)) | 0;
    view.setInt16(outFrame * 2, quantized, true);
  }
  return bytes;
}

export function isAgentAudioPublication(
  publication: { trackName?: string },
  agentTrackName: string,
): boolean {
  return publication.trackName === agentTrackName;
}

/**
 * Whether a remote participant may deliver agent events and audio to the browser.
 * With `agentIdentity` set, only that identity qualifies. Otherwise a LiveKit agent
 * participant (agent kind / agent permission) or the room worker identity for
 * `voiceName` qualifies. A missing participant never qualifies.
 */
export function isAgentParticipant(
  participant:
    | { identity?: string; isAgent?: boolean; permissions?: { agent?: boolean } }
    | undefined,
  expected: { voiceName: string; agentIdentity?: string },
): boolean {
  if (!participant) return false;
  if (expected.agentIdentity) return participant.identity === expected.agentIdentity;
  return (
    participant.isAgent === true ||
    participant.permissions?.agent === true ||
    participant.identity === roomWorkerAgentIdentity(expected.voiceName)
  );
}
