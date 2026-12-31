export function toMonoFloat(input: Int16Array, channels: number): Float32Array {
  if (channels === 1) {
    const mono = new Float32Array(input.length);
    for (let i = 0; i < input.length; i += 1) {
      const sample = input[i] ?? 0;
      mono[i] = sample / (sample < 0 ? 0x8000 : 0x7fff);
    }
    return mono;
  }
  const frames = Math.floor(input.length / channels);
  const mono = new Float32Array(frames);
  for (let i = 0; i < frames; i += 1) {
    let sum = 0;
    for (let ch = 0; ch < channels; ch += 1) {
      sum += input[i * channels + ch] ?? 0;
    }
    mono[i] = sum / channels / 0x8000;
  }
  return mono;
}

export function floatToInt16Scalar(value: number): number {
  const clamped = Math.max(-1, Math.min(1, value));
  return clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
}
