import { PlumbusError, ErrorCode } from '@plumbus/core/errors';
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
  checkAndRecord?(usage: VoiceSessionBudgetUsage): VoiceSessionBudgetCheck;
}

const ALLOWED_BUDGET_CHECK: VoiceSessionBudgetCheck = Object.freeze({ allowed: true });

function isValidBudgetRecord(value: unknown): value is Record<string, number | undefined> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  if ((value as { constructor?: unknown }).constructor !== Object) {
    const proto = Object.getPrototypeOf(value);
    if (
      proto !== Object.prototype &&
      proto !== null &&
      (value instanceof Date ||
        value instanceof Map ||
        value instanceof Set ||
        value instanceof Promise)
    ) {
      return false;
    }
  }
  const record = value as Record<string, unknown>;
  for (const key in record) {
    const entry = record[key];
    if (
      entry !== undefined &&
      (typeof entry !== 'number' || !Number.isFinite(entry) || entry < 0)
    ) {
      return false;
    }
  }
  return true;
}

export function createVoiceSessionBudget(
  config: VoiceSessionBudgetConfig = {},
): VoiceSessionBudget {
  if (!isValidBudgetRecord(config))
    throw new PlumbusError(ErrorCode.Validation, 'Invalid voice session budget');
  const state: VoiceSessionBudgetState = {
    connectionMinutes: 0,
    participantMinutes: 0,
    audioInputSeconds: 0,
    concurrentStreams: 0,
    sttCharacters: 0,
  };

  const checkLimits = (nextUsage: VoiceSessionBudgetUsage): VoiceSessionBudgetCheck => {
    if (
      config.maxConnectionMinutes !== undefined &&
      state.connectionMinutes + (nextUsage.connectionMinutes ?? 0) > config.maxConnectionMinutes
    ) {
      return {
        allowed: false,
        reason: `Voice session exceeded connection minute cap (${config.maxConnectionMinutes}).`,
      };
    }

    if (
      config.maxParticipantMinutes !== undefined &&
      state.participantMinutes + (nextUsage.participantMinutes ?? 0) > config.maxParticipantMinutes
    ) {
      return {
        allowed: false,
        reason: `Voice session exceeded participant minute cap (${config.maxParticipantMinutes}).`,
      };
    }

    if (
      config.maxAudioInputSeconds !== undefined &&
      state.audioInputSeconds + (nextUsage.audioInputSeconds ?? 0) > config.maxAudioInputSeconds
    ) {
      return {
        allowed: false,
        reason: `Voice session exceeded audio input cap (${config.maxAudioInputSeconds}).`,
      };
    }

    if (
      config.maxConcurrentStreams !== undefined &&
      Math.max(state.concurrentStreams, nextUsage.concurrentStreams ?? 0) >
        config.maxConcurrentStreams
    ) {
      return {
        allowed: false,
        reason: `Voice session exceeded concurrent stream cap (${config.maxConcurrentStreams}).`,
      };
    }

    if (
      config.maxSttCharacters !== undefined &&
      state.sttCharacters + (nextUsage.sttCharacters ?? 0) > config.maxSttCharacters
    ) {
      return {
        allowed: false,
        reason: `Voice session exceeded STT character cap (${config.maxSttCharacters}).`,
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
    config,
    get state() {
      return { ...state };
    },
    check(nextUsage = {}) {
      if (!isValidBudgetRecord(nextUsage)) {
        return { allowed: false, reason: 'Invalid voice usage' };
      }
      return checkLimits(nextUsage);
    },
    record(usage) {
      if (!isValidBudgetRecord(usage)) {
        throw new PlumbusError(ErrorCode.Validation, 'Invalid voice usage');
      }
      applyUsage(usage);
      return { ...state };
    },
    checkAndRecord(usage) {
      if (!isValidBudgetRecord(usage)) {
        return { allowed: false, reason: 'Invalid voice usage' };
      }
      const result = checkLimits(usage);
      if (!result.allowed) {
        return result;
      }
      applyUsage(usage);
      return ALLOWED_BUDGET_CHECK;
    },
  };
}
