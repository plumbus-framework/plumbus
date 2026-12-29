interface AudioFormatSpec {
  sampleRate: number;
  channels: number;
}

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
const INT16_RESCALE = 32_767 / 32_768;

export function resamplePcm16(
  audio: Uint8Array,
  source: AudioFormatSpec,
  target: AudioFormatSpec,
): Uint8Array {
  if (source.sampleRate === target.sampleRate && source.channels === target.channels) {
    return audio;
  }

  const srcChannels = Math.max(1, source.channels);
  const dstChannels = Math.max(1, target.channels);
  const totalSamples = audio.byteLength >> 1;
  const rawSrcFrames = Math.floor(totalSamples / srcChannels);

  if (rawSrcFrames === 0) {
    if (source.sampleRate === target.sampleRate) {
      return new Uint8Array(0);
    }
    const dstFrames = Math.max(1, Math.round(target.sampleRate / source.sampleRate));
    return new Uint8Array(dstFrames * dstChannels * 2);
  }

  const dstFrames =
    source.sampleRate === target.sampleRate
      ? rawSrcFrames
      : Math.max(1, Math.round((rawSrcFrames * target.sampleRate) / source.sampleRate));

  let srcInt16: Int16Array;
  if (IS_LITTLE_ENDIAN && (audio.byteOffset & 1) === 0) {
    srcInt16 = new Int16Array(audio.buffer, audio.byteOffset, totalSamples);
  } else {
    srcInt16 = new Int16Array(totalSamples);
    const view = new DataView(audio.buffer, audio.byteOffset, audio.byteLength);
    for (let index = 0; index < totalSamples; index += 1) {
      srcInt16[index] = view.getInt16(index * 2, true);
    }
  }

  const outInt16 = new Int16Array(dstFrames * dstChannels);
  const ratio =
    source.sampleRate === target.sampleRate ? 1 : (rawSrcFrames - 1) / Math.max(1, dstFrames - 1);
  const lastSrc = rawSrcFrames - 1;

  if (srcChannels === 1 && dstChannels === 1) {
    for (let outFrame = 0; outFrame < dstFrames; outFrame += 1) {
      const pos = outFrame * ratio;
      const leftIndex = pos | 0;
      const rightIndex = leftIndex < lastSrc ? leftIndex + 1 : lastSrc;
      const left = srcInt16[leftIndex] ?? 0;
      const right = srcInt16[rightIndex] ?? 0;
      const scaled = (left + (right - left) * (pos - leftIndex)) * INT16_RESCALE;
      outInt16[outFrame] =
        scaled >= 32_767
          ? 32_767
          : scaled <= -32_767
            ? -32_767
            : (scaled + (scaled >= 0 ? 0.5 : -0.5)) | 0;
    }
  } else if (srcChannels === 2 && dstChannels === 1) {
    for (let outFrame = 0; outFrame < dstFrames; outFrame += 1) {
      const pos = outFrame * ratio;
      const leftIndex = pos | 0;
      const rightIndex = leftIndex < lastSrc ? leftIndex + 1 : lastSrc;
      const leftBase = leftIndex * 2;
      const rightBase = rightIndex * 2;
      const left = ((srcInt16[leftBase] ?? 0) + (srcInt16[leftBase + 1] ?? 0)) * 0.5;
      const right = ((srcInt16[rightBase] ?? 0) + (srcInt16[rightBase + 1] ?? 0)) * 0.5;
      const scaled = (left + (right - left) * (pos - leftIndex)) * INT16_RESCALE;
      outInt16[outFrame] =
        scaled >= 32_767
          ? 32_767
          : scaled <= -32_767
            ? -32_767
            : (scaled + (scaled >= 0 ? 0.5 : -0.5)) | 0;
    }
  } else {
    const invSrcChannels = 1 / srcChannels;
    for (let outFrame = 0; outFrame < dstFrames; outFrame += 1) {
      const pos = outFrame * ratio;
      const leftIndex = pos | 0;
      const rightIndex = leftIndex < lastSrc ? leftIndex + 1 : lastSrc;
      const weight = pos - leftIndex;
      const leftBase = leftIndex * srcChannels;
      const rightBase = rightIndex * srcChannels;

      if (dstChannels === 1) {
        let sumLeft = 0;
        let sumRight = 0;
        for (let channel = 0; channel < srcChannels; channel += 1) {
          sumLeft += srcInt16[leftBase + channel] ?? 0;
          sumRight += srcInt16[rightBase + channel] ?? 0;
        }
        const scaled = (sumLeft + (sumRight - sumLeft) * weight) * invSrcChannels * INT16_RESCALE;
        outInt16[outFrame] =
          scaled >= 32_767
            ? 32_767
            : scaled <= -32_767
              ? -32_767
              : (scaled + (scaled >= 0 ? 0.5 : -0.5)) | 0;
      } else {
        const outBase = outFrame * dstChannels;
        for (let channel = 0; channel < dstChannels; channel += 1) {
          const srcChannel = channel < srcChannels ? channel : srcChannels - 1;
          const left = srcInt16[leftBase + srcChannel] ?? 0;
          const right = srcInt16[rightBase + srcChannel] ?? 0;
          const scaled = (left + (right - left) * weight) * INT16_RESCALE;
          outInt16[outBase + channel] =
            scaled >= 32_767
              ? 32_767
              : scaled <= -32_767
                ? -32_767
                : (scaled + (scaled >= 0 ? 0.5 : -0.5)) | 0;
        }
      }
    }
  }

  if (IS_LITTLE_ENDIAN) {
    return new Uint8Array(outInt16.buffer);
  }

  const outBytes = new Uint8Array(outInt16.length * 2);
  const outView = new DataView(outBytes.buffer);
  for (let index = 0; index < outInt16.length; index += 1) {
    outView.setInt16(index * 2, outInt16[index] ?? 0, true);
  }
  return outBytes;
}
