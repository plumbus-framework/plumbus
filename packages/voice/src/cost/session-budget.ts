import { ErrorCode, PlumbusError } from '@plumbus/core/errors';
import { z } from '@plumbus/core/zod';
import type {
  VoiceMediaUsage,
  VoiceSessionBudgetConfig,
  VoiceSessionBudgetState,
} from '../types/cost.js';

export interface VoiceSessionBudgetCheck {
  allowed: boolean;
  reason?: string;
}

type VoiceSessionBudgetUsage = Partial<VoiceMediaUsage> & {
  concurrentStreams?: number;
  sttCharacters?: number;
};

export interface VoiceSessionBudget {
  readonly config: VoiceSessionBudgetConfig;
  readonly state: Readonly<VoiceSessionBudgetState>;
  check(nextUsage?: VoiceSessionBudgetUsage): VoiceSessionBudgetCheck;
  record(usage: VoiceSessionBudgetUsage): VoiceSessionBudgetState;
}

const ALLOWED_BUDGET_CHECK: VoiceSessionBudgetCheck = Object.freeze({ allowed: true });

const nonNegativeFiniteSchema = z.number().finite().nonnegative();
const optionalNonNegativeFiniteSchema = nonNegativeFiniteSchema.optional();

// Explicit z.object() schemas read each numeric budget field once via input[key],
// capturing both own enumerable properties and non-enumerable/prototype class
// getters while rejecting thenables (note: Zod also checks `then` internally)
// and invalid extra properties via Zod.
const budgetConfigSchema = z
  .object({
    maxConnectionMinutes: optionalNonNegativeFiniteSchema,
    maxParticipantMinutes: optionalNonNegativeFiniteSchema,
    maxAudioInputSeconds: optionalNonNegativeFiniteSchema,
    maxConcurrentStreams: optionalNonNegativeFiniteSchema,
    maxSttCharacters: optionalNonNegativeFiniteSchema,
    maxSessionDurationSeconds: optionalNonNegativeFiniteSchema,
    idleTimeoutSeconds: optionalNonNegativeFiniteSchema,
    then: z.undefined().optional(),
  })
  .catchall(optionalNonNegativeFiniteSchema);

const budgetUsageSchema = z
  .object({
    connectionMinutes: optionalNonNegativeFiniteSchema,
    participantMinutes: optionalNonNegativeFiniteSchema,
    audioInputSeconds: optionalNonNegativeFiniteSchema,
    audioOutputSeconds: optionalNonNegativeFiniteSchema,
    characters: optionalNonNegativeFiniteSchema,
    concurrentStreams: optionalNonNegativeFiniteSchema,
    sttCharacters: optionalNonNegativeFiniteSchema,
    then: z.undefined().optional(),
  })
  .catchall(optionalNonNegativeFiniteSchema);

export function createVoiceSessionBudget(
  config: VoiceSessionBudgetConfig = {},
): VoiceSessionBudget {
  const parsedConfig = budgetConfigSchema.safeParse(config);
  if (!parsedConfig.success) {
    throw new PlumbusError(ErrorCode.Validation, 'Invalid voice session budget');
  }
  const resolvedConfig: VoiceSessionBudgetConfig = parsedConfig.data;
  const state: VoiceSessionBudgetState = {
    connectionMinutes: 0,
    participantMinutes: 0,
    audioInputSeconds: 0,
    concurrentStreams: 0,
    sttCharacters: 0,
  };

  const checkLimits = (nextUsage: VoiceSessionBudgetUsage): VoiceSessionBudgetCheck => {
    if (
      resolvedConfig.maxConnectionMinutes !== undefined &&
      state.connectionMinutes + (nextUsage.connectionMinutes ?? 0) >
        resolvedConfig.maxConnectionMinutes
    ) {
      return {
        allowed: false,
        reason: `Voice session exceeded connection minute cap (${resolvedConfig.maxConnectionMinutes}).`,
      };
    }

    if (
      resolvedConfig.maxParticipantMinutes !== undefined &&
      state.participantMinutes + (nextUsage.participantMinutes ?? 0) >
        resolvedConfig.maxParticipantMinutes
    ) {
      return {
        allowed: false,
        reason: `Voice session exceeded participant minute cap (${resolvedConfig.maxParticipantMinutes}).`,
      };
    }

    if (
      resolvedConfig.maxAudioInputSeconds !== undefined &&
      state.audioInputSeconds + (nextUsage.audioInputSeconds ?? 0) >
        resolvedConfig.maxAudioInputSeconds
    ) {
      return {
        allowed: false,
        reason: `Voice session exceeded audio input cap (${resolvedConfig.maxAudioInputSeconds}).`,
      };
    }

    if (
      resolvedConfig.maxConcurrentStreams !== undefined &&
      Math.max(state.concurrentStreams, nextUsage.concurrentStreams ?? 0) >
        resolvedConfig.maxConcurrentStreams
    ) {
      return {
        allowed: false,
        reason: `Voice session exceeded concurrent stream cap (${resolvedConfig.maxConcurrentStreams}).`,
      };
    }

    if (
      resolvedConfig.maxSttCharacters !== undefined &&
      state.sttCharacters + (nextUsage.sttCharacters ?? 0) > resolvedConfig.maxSttCharacters
    ) {
      return {
        allowed: false,
        reason: `Voice session exceeded STT character cap (${resolvedConfig.maxSttCharacters}).`,
      };
    }

    return ALLOWED_BUDGET_CHECK;
  };

  const applyUsage = (usage: VoiceSessionBudgetUsage): void => {
    if (usage.connectionMinutes !== undefined) {
      state.connectionMinutes += usage.connectionMinutes;
    }
    if (usage.participantMinutes !== undefined) {
      state.participantMinutes += usage.participantMinutes;
    }
    if (usage.audioInputSeconds !== undefined) {
      state.audioInputSeconds += usage.audioInputSeconds;
    }
    if (
      usage.concurrentStreams !== undefined &&
      usage.concurrentStreams > state.concurrentStreams
    ) {
      state.concurrentStreams = usage.concurrentStreams;
    }
    if (usage.sttCharacters !== undefined) {
      state.sttCharacters += usage.sttCharacters;
    }
  };

  return {
    config: resolvedConfig,
    get state() {
      return { ...state };
    },
    check(nextUsage = {}) {
      const parsed = budgetUsageSchema.safeParse(nextUsage);
      if (!parsed.success) {
        return { allowed: false, reason: 'Invalid voice usage' };
      }
      return checkLimits(parsed.data);
    },
    record(usage) {
      const parsed = budgetUsageSchema.safeParse(usage);
      if (!parsed.success) {
        throw new PlumbusError(ErrorCode.Validation, 'Invalid voice usage');
      }
      applyUsage(parsed.data);
      return { ...state };
    },
  };
}
