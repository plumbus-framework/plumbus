export interface Pcm16InputGainOptions {
  inputGainDb?: number;
  targetRmsDb?: number;
  enableInputNormalization?: boolean;
  maxGainDb?: number;
}

export interface Pcm16LevelStats {
  rmsDb: number;
  peakDb: number;
}

const DEFAULT_TARGET_RMS_DB = -24;
const DEFAULT_MAX_GAIN_DB = 18;
const PEAK_LIMIT_LINEAR = 0.95;
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

export function analyzePcm16Levels(data: Uint8Array): Pcm16LevelStats {
  if (data.byteLength < 2) {
    return { rmsDb: -Infinity, peakDb: -Infinity };
  }

  const sampleCount = data.byteLength >>> 1;
  // Summed as fractions: integer squares outgrow 32 bits within a few samples, which makes the
  // engine leave its fast integer path. Dividing by a power of two is exact.
  let sumSquares = 0;
  let peak = 0;

  if (IS_LITTLE_ENDIAN && (data.byteOffset & 1) === 0) {
    const samples = new Int16Array(data.buffer, data.byteOffset, sampleCount);
    for (let index = 0; index < sampleCount; index += 1) {
      const sample = (samples[index] as number) / 32_768;
      const magnitude = sample < 0 ? -sample : sample;
      if (magnitude > peak) peak = magnitude;
      sumSquares += sample * sample;
    }
  } else {
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    for (let index = 0; index < sampleCount; index += 1) {
      const sample = view.getInt16(index * 2, true) / 32_768;
      const magnitude = sample < 0 ? -sample : sample;
      if (magnitude > peak) peak = magnitude;
      sumSquares += sample * sample;
    }
  }

  return {
    rmsDb: linearToDb(Math.sqrt(sumSquares / Math.max(1, sampleCount))),
    peakDb: linearToDb(peak),
  };
}

export function applyPcm16InputGain(
  data: Uint8Array,
  options: Pcm16InputGainOptions = {},
  precomputedStats?: Pcm16LevelStats,
): { data: Uint8Array; stats: Pcm16LevelStats; appliedGainDb: number } {
  const stats = precomputedStats ?? analyzePcm16Levels(data);
  let appliedGainDb = options.inputGainDb ?? 0;

  if (options.enableInputNormalization && Number.isFinite(stats.rmsDb)) {
    const targetRmsDb = options.targetRmsDb ?? DEFAULT_TARGET_RMS_DB;
    const maxGainDb = options.maxGainDb ?? DEFAULT_MAX_GAIN_DB;
    if (stats.rmsDb < targetRmsDb) {
      const normalizationGain = Math.min(maxGainDb, targetRmsDb - stats.rmsDb);
      appliedGainDb += normalizationGain;
    }
  }

  if (appliedGainDb === 0 || data.byteLength < 2) {
    return { data, stats, appliedGainDb: 0 };
  }

  const gainLinear = 10 ** (appliedGainDb / 20);
  const inputPeakLinear = Number.isFinite(stats.peakDb) ? 10 ** (stats.peakDb / 20) : 0;
  const scaledPeak = inputPeakLinear * gainLinear;
  const effectiveGain =
    scaledPeak > PEAK_LIMIT_LINEAR && inputPeakLinear > 0
      ? PEAK_LIMIT_LINEAR / inputPeakLinear
      : gainLinear;

  const sampleCount = data.byteLength >>> 1;
  const output = new Uint8Array(data.byteLength);
  const scale = effectiveGain * (32_767 / 32_768);

  let outSumSquares = 0;
  let outPeak = 0;

  if (IS_LITTLE_ENDIAN && (data.byteOffset & 1) === 0) {
    const in16 = new Int16Array(data.buffer, data.byteOffset, sampleCount);
    const out16 = new Int16Array(output.buffer, 0, sampleCount);
    for (let index = 0; index < sampleCount; index += 1) {
      const scaled = (in16[index] as number) * scale;
      const int16 = scaled >= 32_767 ? 32_767 : scaled <= -32_767 ? -32_767 : Math.round(scaled);
      out16[index] = int16;
      const normalized = int16 / 32_768;
      const magnitude = normalized < 0 ? -normalized : normalized;
      if (magnitude > outPeak) outPeak = magnitude;
      outSumSquares += normalized * normalized;
    }
  } else if (IS_LITTLE_ENDIAN) {
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const out16 = new Int16Array(output.buffer, 0, sampleCount);
    for (let index = 0; index < sampleCount; index += 1) {
      const scaled = view.getInt16(index * 2, true) * scale;
      const int16 = scaled >= 32_767 ? 32_767 : scaled <= -32_767 ? -32_767 : Math.round(scaled);
      out16[index] = int16;
      const normalized = int16 / 32_768;
      const magnitude = normalized < 0 ? -normalized : normalized;
      if (magnitude > outPeak) outPeak = magnitude;
      outSumSquares += normalized * normalized;
    }
  } else {
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const outputView = new DataView(output.buffer);
    for (let index = 0; index < sampleCount; index += 1) {
      const scaled = view.getInt16(index * 2, true) * scale;
      const int16 = scaled >= 32_767 ? 32_767 : scaled <= -32_767 ? -32_767 : Math.round(scaled);
      outputView.setInt16(index * 2, int16, true);
      const normalized = int16 / 32_768;
      const magnitude = normalized < 0 ? -normalized : normalized;
      if (magnitude > outPeak) outPeak = magnitude;
      outSumSquares += normalized * normalized;
    }
  }

  const outRms = Math.sqrt(outSumSquares / Math.max(1, sampleCount));
  return {
    data: output,
    stats: {
      rmsDb: linearToDb(outRms),
      peakDb: linearToDb(outPeak),
    },
    appliedGainDb,
  };
}

export function resolvePcm16InputGainOptions(
  sttOptions: Record<string, unknown> | undefined,
): Pcm16InputGainOptions {
  return {
    inputGainDb: readNumberOption(sttOptions, 'inputGainDb'),
    targetRmsDb: readNumberOption(sttOptions, 'targetRmsDb'),
    enableInputNormalization: readBooleanOption(sttOptions, 'enableInputNormalization'),
    maxGainDb: readNumberOption(sttOptions, 'maxGainDb'),
  };
}

function linearToDb(value: number): number {
  if (value <= 0) {
    return -Infinity;
  }
  return 20 * Math.log10(value);
}

function readNumberOption(
  options: Record<string, unknown> | undefined,
  key: string,
): number | undefined {
  const value = options?.[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function readBooleanOption(
  options: Record<string, unknown> | undefined,
  key: string,
): boolean | undefined {
  const value = options?.[key];
  return typeof value === 'boolean' ? value : undefined;
}
