export interface AudioFrame {
  data: Uint8Array;
  sampleRate: number;
  channels: number;
  format?: 'pcm16';
}

export interface AudioFormatSpec {
  sampleRate: number;
  channels: number;
  format?: 'pcm16';
}

/** Rate pairs we already warned about — the JS linear resampler has no
 * anti-alias filter, so any live-path resample deserves a loud, once-per-pair
 * flag rather than silent quality loss. */
const warnedResamplePairs = new Set<string>();

export function normalizeAudioFrame(frame: AudioFrame, target: AudioFormatSpec): AudioFrame {
  if (
    frame.sampleRate === target.sampleRate &&
    frame.channels === target.channels &&
    (frame.format ?? 'pcm16') === (target.format ?? 'pcm16')
  ) {
    return frame;
  }

  if (frame.sampleRate !== target.sampleRate) {
    const pairKey = `${frame.sampleRate}->${target.sampleRate}`;
    if (!warnedResamplePairs.has(pairKey)) {
      warnedResamplePairs.add(pairKey);
      console.warn(
        '[voice-audio] JS linear resampler engaged (no anti-alias filter) — audio quality on this path is degraded; align the transport audio format with the STT format instead',
        { from: frame.sampleRate, to: target.sampleRate },
      );
    }
  }

  const resampled = resamplePcm16(frame.data, frame, target);
  return {
    data: resampled,
    sampleRate: target.sampleRate,
    channels: target.channels,
    format: target.format ?? 'pcm16',
  };
}

const RATE_SPEC_RE = /rate=(\d+)/;
const CHANNELS_SPEC_RE = /channels=(\d+)/;
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

export function resamplePcm16(
  audio: Uint8Array,
  source: AudioFormatSpec,
  target: AudioFormatSpec,
): Uint8Array {
  if (source.sampleRate === target.sampleRate && source.channels === target.channels) {
    return audio;
  }

  let samples = readPcm16Int16View(audio);
  let currentChannels = Math.max(1, source.channels);
  const targetChannels = Math.max(1, target.channels);

  // Fast fused path for mono-to-mono sample rate conversion (no intermediate allocations).
  if (currentChannels === 1 && targetChannels === 1) {
    const resampled = linearResampleMonoInt16(samples, source.sampleRate, target.sampleRate);
    return int16ToPcm16Bytes(resampled);
  }

  // Downmix before resampling so linear interpolation runs on fewer channels.
  if (currentChannels > targetChannels) {
    samples = convertChannelsInt16(samples, currentChannels, targetChannels);
    currentChannels = targetChannels;
  }
  if (source.sampleRate !== target.sampleRate) {
    samples =
      currentChannels === 1
        ? linearResampleMonoInt16(samples, source.sampleRate, target.sampleRate)
        : linearResampleInt16(samples, source.sampleRate, target.sampleRate, currentChannels);
  }
  if (currentChannels !== targetChannels) {
    samples = convertChannelsInt16(samples, currentChannels, targetChannels);
  }
  return int16ToPcm16Bytes(samples);
}

export function parseAudioFormatSpec(contentType: string | undefined): AudioFormatSpec {
  const normalized = (contentType ?? 'pcm16;rate=16000;channels=1').toLowerCase();
  if (normalized === 'pcm16-16k') {
    return { sampleRate: 16_000, channels: 1, format: 'pcm16' };
  }
  if (normalized === 'pcm16-24k') {
    return { sampleRate: 24_000, channels: 1, format: 'pcm16' };
  }

  const rateMatch = normalized.match(RATE_SPEC_RE);
  const channelsMatch = normalized.match(CHANNELS_SPEC_RE);
  return {
    sampleRate: Number(rateMatch?.[1] ?? 16_000),
    channels: Number(channelsMatch?.[1] ?? 1),
    format: 'pcm16',
  };
}

export function audioFormatToWireValue(format: AudioFormatSpec): string {
  return `${format.format ?? 'pcm16'};rate=${format.sampleRate};channels=${format.channels}`;
}

function readPcm16Int16View(audio: Uint8Array): Int16Array {
  const sampleCount = audio.byteLength >>> 1;
  if (IS_LITTLE_ENDIAN && (audio.byteOffset & 1) === 0) {
    return new Int16Array(audio.buffer, audio.byteOffset, sampleCount);
  }
  const samples = new Int16Array(sampleCount);
  const view = new DataView(audio.buffer, audio.byteOffset, audio.byteLength);
  for (let index = 0; index < sampleCount; index += 1) {
    samples[index] = view.getInt16(index * 2, true);
  }
  return samples;
}

function int16ToPcm16Bytes(samples: Int16Array): Uint8Array {
  if (IS_LITTLE_ENDIAN) {
    return new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
  }
  const output = new Uint8Array(samples.length * 2);
  const view = new DataView(output.buffer);
  for (let index = 0; index < samples.length; index += 1) {
    view.setInt16(index * 2, samples[index] ?? 0, true);
  }
  return output;
}

function clampInt16(value: number): number {
  const rounded = Math.round(value);
  if (rounded > 32_767) return 32_767;
  if (rounded < -32_768) return -32_768;
  return rounded;
}

function linearResampleMonoInt16(
  samples: Int16Array,
  sourceRate: number,
  targetRate: number,
): Int16Array {
  const frameCount = Math.max(1, samples.length);
  const outputFrames = Math.max(1, Math.round((frameCount * targetRate) / sourceRate));
  const output = new Int16Array(outputFrames);
  if (samples.length === 0) {
    return output;
  }
  const ratio = (frameCount - 1) / Math.max(1, outputFrames - 1);
  const lastIndex = frameCount - 1;

  for (let outFrame = 0; outFrame < outputFrames; outFrame += 1) {
    const sourcePosition = outFrame * ratio;
    const leftIndex = sourcePosition | 0;
    const rightIndex = leftIndex < lastIndex ? leftIndex + 1 : lastIndex;
    const weight = sourcePosition - leftIndex;
    const left = samples[leftIndex] as number;
    const right = samples[rightIndex] as number;
    // Both endpoints are Int16 and weight is in [0, 1], so the rounded value stays in Int16 range.
    output[outFrame] = Math.round(left + (right - left) * weight);
  }

  return output;
}

function linearResampleInt16(
  samples: Int16Array,
  sourceRate: number,
  targetRate: number,
  channels: number,
): Int16Array {
  if (sourceRate === targetRate) {
    return samples;
  }

  const frameCount = Math.max(1, Math.floor(samples.length / Math.max(1, channels)));
  const outputFrames = Math.max(1, Math.round((frameCount * targetRate) / sourceRate));
  const output = new Int16Array(outputFrames * channels);
  const ratio = (frameCount - 1) / Math.max(1, outputFrames - 1);
  const lastIndex = frameCount - 1;

  for (let outFrame = 0; outFrame < outputFrames; outFrame += 1) {
    const sourcePosition = outFrame * ratio;
    const leftIndex = sourcePosition | 0;
    const rightIndex = leftIndex < lastIndex ? leftIndex + 1 : lastIndex;
    const weight = sourcePosition - leftIndex;
    const leftBase = leftIndex * channels;
    const rightBase = rightIndex * channels;
    const outBase = outFrame * channels;

    for (let channel = 0; channel < channels; channel += 1) {
      const left = samples[leftBase + channel] ?? 0;
      const right = samples[rightBase + channel] ?? 0;
      output[outBase + channel] = clampInt16(left + (right - left) * weight);
    }
  }

  return output;
}

function convertChannelsInt16(
  samples: Int16Array,
  sourceChannels: number,
  targetChannels: number,
): Int16Array {
  if (sourceChannels === targetChannels) {
    return samples;
  }

  const frameCount = Math.floor(samples.length / Math.max(1, sourceChannels));
  const output = new Int16Array(frameCount * targetChannels);

  if (targetChannels === 1 && sourceChannels > 1) {
    for (let frame = 0; frame < frameCount; frame += 1) {
      let sum = 0;
      const base = frame * sourceChannels;
      for (let channel = 0; channel < sourceChannels; channel += 1) {
        sum += samples[base + channel] ?? 0;
      }
      output[frame] = clampInt16(sum / sourceChannels);
    }
    return output;
  }

  for (let frame = 0; frame < frameCount; frame += 1) {
    const inBase = frame * sourceChannels;
    const outBase = frame * targetChannels;
    for (let channel = 0; channel < targetChannels; channel += 1) {
      output[outBase + channel] = samples[inBase + Math.min(channel, sourceChannels - 1)] ?? 0;
    }
  }

  return output;
}
