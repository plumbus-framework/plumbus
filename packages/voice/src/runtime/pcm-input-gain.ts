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

export function analyzePcm16Levels(data: Uint8Array): Pcm16LevelStats {
  if (data.byteLength < 2) {
    return { rmsDb: -Infinity, peakDb: -Infinity };
  }

  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const sampleCount = Math.floor(data.byteLength / 2);
  let sumSquares = 0;
  let peak = 0;

  for (let index = 0; index < sampleCount; index += 1) {
    const sample = view.getInt16(index * 2, true) / 32_768;
    const magnitude = Math.abs(sample);
    peak = Math.max(peak, magnitude);
    sumSquares += sample * sample;
  }

  const rms = Math.sqrt(sumSquares / Math.max(1, sampleCount));
  return {
    rmsDb: linearToDb(rms),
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

  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const sampleCount = Math.floor(data.byteLength / 2);
  const output = new Uint8Array(data.byteLength);
  const outputView = new DataView(output.buffer);

  let outSumSquares = 0;
  let outPeak = 0;
  for (let index = 0; index < sampleCount; index += 1) {
    const sample = (view.getInt16(index * 2, true) / 32_768) * effectiveGain;
    const clamped = sample > 1 ? 1 : sample < -1 ? -1 : sample;
    const int16 = Math.round(clamped * 32_767);
    outputView.setInt16(index * 2, int16, true);
    const outNormalized = int16 / 32_768;
    const magnitude = Math.abs(outNormalized);
    if (magnitude > outPeak) outPeak = magnitude;
    outSumSquares += outNormalized * outNormalized;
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
