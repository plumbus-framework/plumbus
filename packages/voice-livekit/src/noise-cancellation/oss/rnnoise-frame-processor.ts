import { AudioFrame, FrameProcessor } from '@livekit/rtc-node';
import { ErrorCode, PlumbusError } from '@plumbus/core/errors';
import type { DenoiseState, Rnnoise } from '@shiguredo/rnnoise-wasm';
import { floatToInt16Scalar, toMonoFloat } from './pcm.js';

const RNNOISE_SAMPLE_RATE = 48_000;

let rnnoiseFactoryPromise: Promise<Rnnoise | null> | undefined;

async function loadRnnoiseFactory(): Promise<Rnnoise | null> {
  if (!rnnoiseFactoryPromise) {
    rnnoiseFactoryPromise = import('@shiguredo/rnnoise-wasm')
      .then(({ Rnnoise }) => Rnnoise.load())
      .catch(() => null);
  }
  return rnnoiseFactoryPromise;
}

class RnnoiseFrameProcessor extends FrameProcessor<AudioFrame> {
  private enabled = true;
  private closed = false;
  private denoiseState: DenoiseState | null = null;
  private frameSize = 480;
  private workFrame = new Float32Array(480);
  private pending = new Float32Array(0);

  constructor() {
    super();
    void this.initialize().catch(() => undefined);
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
  }

  private async initialize(): Promise<void> {
    const factory = await loadRnnoiseFactory();
    if (this.closed) return;
    if (!factory) {
      throw new PlumbusError(
        ErrorCode.DependencyViolation,
        '@shiguredo/rnnoise-wasm failed to load',
      );
    }
    this.frameSize = factory.frameSize;
    if (this.workFrame.length !== this.frameSize) {
      this.workFrame = new Float32Array(this.frameSize);
    }
    this.denoiseState = factory.createDenoiseState();
  }

  process(frame: AudioFrame): AudioFrame {
    if (!this.enabled || !this.denoiseState) {
      return frame;
    }

    const input = resampleTo48kMonoFloat(frame);
    const merged = concatFloat32(this.pending, input);
    const output = new Float32Array(merged.length);
    let writeIndex = 0;

    for (let offset = 0; offset + this.frameSize <= merged.length; offset += this.frameSize) {
      this.workFrame.set(merged.subarray(offset, offset + this.frameSize));
      this.denoiseState.processFrame(this.workFrame);
      output.set(this.workFrame, writeIndex);
      writeIndex += this.frameSize;
    }

    const consumed = Math.floor(merged.length / this.frameSize) * this.frameSize;
    this.pending =
      consumed < merged.length ? new Float32Array(merged.subarray(consumed)) : new Float32Array(0);

    const processed = output.subarray(0, writeIndex);
    if (processed.length === 0) {
      return frame;
    }

    return downsampleFloatToFrame(processed, frame);
  }

  close(): void {
    this.closed = true;
    this.denoiseState?.destroy();
    this.denoiseState = null;
    this.pending = new Float32Array(0);
  }
}

export function createRnnoiseFrameProcessor(): FrameProcessor<AudioFrame> {
  return new RnnoiseFrameProcessor();
}

function resampleTo48kMonoFloat(frame: AudioFrame): Float32Array {
  const mono = toMonoFloat(frame.data, frame.channels);

  if (frame.sampleRate === RNNOISE_SAMPLE_RATE) {
    return mono;
  }

  const ratio = RNNOISE_SAMPLE_RATE / frame.sampleRate;
  const outputLength = Math.max(1, Math.round(mono.length * ratio));
  const output = new Float32Array(outputLength);
  for (let i = 0; i < outputLength; i += 1) {
    const sourceIndex = Math.min(mono.length - 1, Math.floor(i / ratio));
    output[i] = mono[sourceIndex] ?? 0;
  }
  return output;
}

function concatFloat32(a: Float32Array, b: Float32Array): Float32Array {
  if (a.length === 0) return b;
  if (b.length === 0) return a;
  const merged = new Float32Array(a.length + b.length);
  merged.set(a, 0);
  merged.set(b, a.length);
  return merged;
}

function downsampleFloatToFrame(processed48k: Float32Array, original: AudioFrame): AudioFrame {
  if (original.sampleRate === RNNOISE_SAMPLE_RATE && original.channels === 1) {
    const pcm = new Int16Array(processed48k.length);
    for (let i = 0; i < pcm.length; i += 1) {
      pcm[i] = floatToInt16Scalar(processed48k[i] ?? 0);
    }
    return new AudioFrame(pcm, original.sampleRate, original.channels, pcm.length);
  }

  const ratio = original.sampleRate / RNNOISE_SAMPLE_RATE;
  const frames = Math.max(1, Math.round(processed48k.length * ratio));
  const output = new Int16Array(frames * original.channels);
  for (let i = 0; i < frames; i += 1) {
    const sourceIndex = Math.min(processed48k.length - 1, Math.floor(i / ratio));
    const sample = floatToInt16Scalar(processed48k[sourceIndex] ?? 0);
    for (let ch = 0; ch < original.channels; ch += 1) {
      output[i * original.channels + ch] = sample;
    }
  }
  return new AudioFrame(output, original.sampleRate, original.channels, frames);
}
