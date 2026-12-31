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

export async function recordProviderUsage(
  ctx: ExecutionContext,
  provider: Pick<STTProvider | TTSProvider, 'usage' | 'usageIsCumulative' | 'capabilities'>,
  billable: boolean,
  args: {
    sessionId: string;
    turnId: string;
    text?: string;
    projectId?: string;
    stt?: VoiceSttConfig;
    tts?: VoiceTtsConfig;
  },
): Promise<void> {
  if (!billable) {
    // What a non-billable turn used must not be billed as part of the next one.
    if (provider.usageIsCumulative) usageSinceLastTurn(provider);
    return;
  }

  const usageRecords = usageSinceLastTurn(provider);
  const capabilities = provider.capabilities as { knownModels?: readonly VoiceModelOption[] };
  const knownModels = capabilities.knownModels;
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
        operationName: resolveOperationName(operation),
        relatedEntityType: 'InterviewSession',
        relatedEntityId: args.sessionId,
      },
    });
  }
}

const recordedTotals = new WeakMap<object, Map<string, number>>();

/** A provider's usage since it was last recorded. Reported as is unless it keeps a running total. */
function usageSinceLastTurn(
  provider: Pick<STTProvider | TTSProvider, 'usage' | 'usageIsCumulative'>,
): VoiceUsageRecord[] {
  const records = provider.usage?.() ?? [];
  if (!provider.usageIsCumulative) return records;
  const totals = recordedTotals.get(provider) ?? new Map<string, number>();
  recordedTotals.set(provider, totals);
  const added: VoiceUsageRecord[] = [];
  for (const record of records) {
    const key = JSON.stringify([record.provider, record.kind, record.unit, record.model]);
    const before = totals.get(key) ?? 0;
    totals.set(key, record.quantity);
    // A smaller total means the provider started counting again, e.g. after a reconnect.
    const quantity = record.quantity < before ? record.quantity : record.quantity - before;
    if (quantity > 0) added.push({ ...record, quantity: Math.round(quantity * 1e6) / 1e6 });
  }
  return added;
}

export async function recordDirectUtteranceCost(
  ctx: ExecutionContext,
  args: {
    text: string;
    projectId?: string;
    sessionId: string;
    operationName: DirectUtteranceCostOperation;
    tts: VoiceTtsConfig;
    provider: string;
  },
): Promise<void> {
  const characters = args.text.trim().length;
  if (characters === 0) {
    return;
  }

  const model = resolveTtsCostModelKey(args.tts) ?? args.tts.model;
  if (!model) {
    return;
  }

  await recordVoiceCost(ctx, {
    operation: 'synthesize',
    provider: args.provider,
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
