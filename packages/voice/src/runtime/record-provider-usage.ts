import type { ExecutionContext } from '@plumbus/core';
import {
  resolveSttCostModelKey,
  resolveTtsCostModelKey,
} from '../cost/estimate-voice-turn-cost.js';
import { recordVoiceCost } from '../cost/record-voice-cost.js';
import type { STTProvider } from '../providers/base/stt-provider.js';
import type { TTSProvider } from '../providers/base/tts-provider.js';
import type { VoiceCostOperation, VoiceMediaUsage, VoiceUsageRecord } from '../types/cost.js';
import type { VoiceModelOption } from '../types/provider.js';
import type { VoiceSttConfig, VoiceTtsConfig } from '../types/voice.js';

export type DirectUtteranceCostOperation =
  | 'voice.backchannel'
  | 'voice.hearing_repair'
  | 'voice.replay';

type UsageProvider = Pick<
  STTProvider | TTSProvider,
  'usage' | 'usageIsCumulative' | 'capabilities'
>;

// Released add-ons predate usageMode. Their usage() is a non-destructive lifetime
// snapshot. Preserve the existing incremental contract for other adapters.
const cumulativeProviders = new Set([
  'openai-whisper',
  'openai-realtime',
  'openai',
  'soniox',
  'elevenlabs',
  'minimax',
  'deepdub',
]);

// Counters belong to the provider instance, including when runVoiceTurn is used
// directly. A session's providers and their cursors can be collected together.
const usageCursors = new WeakMap<UsageProvider, Map<string, number>>();

function hasCumulativeUsage(provider: UsageProvider, id: string): boolean {
  const mode = provider.capabilities.usageMode;
  if (mode !== undefined) return mode === 'cumulative';
  return provider.usageIsCumulative ?? cumulativeProviders.has(id);
}

function takeProviderUsage(
  provider: UsageProvider,
  records = provider.usage?.() ?? [],
): VoiceUsageRecord[] {
  const deltas: VoiceUsageRecord[] = [];
  for (const record of records) {
    if (!hasCumulativeUsage(provider, record.provider)) {
      deltas.push(record);
      continue;
    }
    let cursor = usageCursors.get(provider);
    if (!cursor) {
      cursor = new Map();
      usageCursors.set(provider, cursor);
    }
    const key = JSON.stringify([record.provider, record.kind, record.model, record.unit]);
    const previous = cursor.get(key) ?? 0;
    cursor.set(key, record.quantity);
    // A lower snapshot starts a fresh counter after e.g. a reconnect.
    const quantity = record.quantity < previous ? record.quantity : record.quantity - previous;
    if (quantity > 0) deltas.push({ ...record, quantity: Math.round(quantity * 1e6) / 1e6 });
  }
  return deltas;
}

export async function recordProviderUsage(
  ctx: ExecutionContext,
  provider: UsageProvider,
  billable: boolean,
  args: {
    sessionId: string;
    turnId?: string;
    operationName?: DirectUtteranceCostOperation;
    records?: VoiceUsageRecord[];
    text?: string;
    projectId?: string;
    stt?: VoiceSttConfig;
    tts?: VoiceTtsConfig;
  },
): Promise<void> {
  if (!billable) {
    // Exclude non-billable usage from the next delta without draining incremental providers.
    if (hasCumulativeUsage(provider, provider.capabilities.id)) takeProviderUsage(provider);
    return;
  }

  const usageRecords = args.records ?? takeProviderUsage(provider);
  const knownModels = provider.capabilities.knownModels;
  for (const record of usageRecords) {
    const operation = mapUsageKind(record.kind);
    const mediaUsage = mapMediaUsage(record, args.text);
    const rawModel = record.model ?? record.provider;
    const model = resolvePricingModelKey(operation, rawModel, args, knownModels);

    await recordVoiceCost(ctx, {
      operation,
      provider: record.provider,
      model,
      mediaUsage,
      latencyMs: 0,
      costContext: {
        projectId: args.projectId,
        serviceArea: 'voice',
        operationName: args.operationName ?? resolveOperationName(operation),
        relatedEntityType: 'InterviewSession',
        relatedEntityId: args.sessionId,
      },
    });
  }
}

export async function recordDirectUtteranceCost(
  ctx: ExecutionContext,
  args: {
    text: string;
    projectId?: string;
    sessionId: string;
    operationName: DirectUtteranceCostOperation;
    tts: VoiceTtsConfig;
    ttsProvider: TTSProvider;
    completed: boolean;
  },
): Promise<void> {
  const records = args.ttsProvider.usage?.() ?? [];
  if (records.length > 0) {
    // An unchanged lifetime counter is a real reading of zero additional usage.
    await recordProviderUsage(ctx, args.ttsProvider, true, {
      ...args,
      records: takeProviderUsage(args.ttsProvider, records),
    });
    return;
  }
  if (!args.completed) return;
  const characters = args.text.trim().length;
  if (characters === 0) {
    return;
  }

  const model =
    resolveTtsCostModelKey(args.tts, args.ttsProvider.capabilities.knownModels) ?? args.tts.model;
  if (!model) {
    return;
  }

  await recordVoiceCost(ctx, {
    operation: 'synthesize',
    provider: args.tts.provider,
    model,
    mediaUsage: { characters },
    latencyMs: 0,
    costContext: {
      projectId: args.projectId,
      serviceArea: 'voice',
      operationName: args.operationName,
      relatedEntityType: 'InterviewSession',
      relatedEntityId: args.sessionId,
    },
  });
}

function resolvePricingModelKey(
  operation: VoiceCostOperation,
  rawModel: string,
  args: { stt?: VoiceSttConfig; tts?: VoiceTtsConfig },
  knownModels?: readonly VoiceModelOption[],
): string {
  if (operation === 'transcribe' && args.stt) {
    return resolveSttCostModelKey(args.stt, knownModels) ?? rawModel;
  }
  if (operation === 'synthesize' && args.tts) {
    return resolveTtsCostModelKey(args.tts, knownModels) ?? rawModel;
  }
  return rawModel;
}

function resolveOperationName(operation: VoiceCostOperation): string {
  if (operation === 'transcribe') {
    return 'voice.transcribe';
  }
  if (operation === 'synthesize') {
    return 'voice.synthesize';
  }
  return 'voice.transport';
}

function mapUsageKind(kind: string): VoiceCostOperation {
  if (kind === 'transcribe' || kind === 'synthesize' || kind === 'transport') {
    return kind;
  }
  return 'synthesize';
}

function mapMediaUsage(
  record: {
    kind: string;
    quantity: number;
    unit: string;
  },
  text?: string,
): VoiceMediaUsage {
  switch (record.unit) {
    case 'seconds':
      return record.kind === 'transcribe'
        ? { audioInputSeconds: record.quantity }
        : { audioOutputSeconds: record.quantity };
    case 'minutes':
      return record.kind === 'transport'
        ? { connectionMinutes: record.quantity, participantMinutes: record.quantity }
        : { connectionMinutes: record.quantity };
    case 'characters':
      return { characters: record.quantity };
    default:
      return { characters: text?.length ?? record.quantity };
  }
}
