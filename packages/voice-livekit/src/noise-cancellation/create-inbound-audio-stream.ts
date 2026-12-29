import { AudioStream, type RemoteTrack } from '@livekit/rtc-node';
import type { ResolvedNoiseCancellation } from '@plumbus/voice/provider-kit';
import { consumeAudioStream } from '../runtime/consume-audio-stream.js';
import { resolveAgentNoiseCancellationOption } from './resolve-noise-cancellation.js';

export interface PcmFormat {
  sampleRate: number;
  channels: number;
  frameSizeMs?: number;
}

export function createInboundAudioStream(
  track: RemoteTrack,
  format: PcmFormat,
  noiseCancellation: ResolvedNoiseCancellation,
): AudioStream {
  const ncOption = resolveAgentNoiseCancellationOption(noiseCancellation);
  const options = {
    sampleRate: format.sampleRate,
    numChannels: format.channels,
    ...(format.frameSizeMs !== undefined ? { frameSizeMs: format.frameSizeMs } : {}),
    ...(ncOption ? { noiseCancellation: ncOption } : {}),
  };
  return new AudioStream(track, options);
}

export async function forwardRemoteAudio(
  track: RemoteTrack,
  format: PcmFormat,
  noiseCancellation: ResolvedNoiseCancellation,
  onAudio: (audio: Uint8Array) => Promise<void> | void,
  signal?: AbortSignal,
): Promise<void> {
  const stream = createInboundAudioStream(track, format, noiseCancellation);
  await consumeAudioStream(
    stream,
    ({ data }) => onAudio(new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice()),
    signal,
  );
}
