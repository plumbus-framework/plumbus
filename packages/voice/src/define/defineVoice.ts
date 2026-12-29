import { ErrorCode, PlumbusError } from '@plumbus/core/errors';
import { z } from '@plumbus/core/zod';
import { deepFreeze } from '../internal/deep-freeze.js';
import type {
  DeliveryTone,
  ToneProfileId,
  VoiceBrain,
  VoiceConfig,
  VoiceDefinition,
} from '../types/voice.js';

const deliveryToneSchema = z.object({
  profile: z.string().min(1).optional(),
  pace: z.enum(['slow', 'normal', 'fast']).optional(),
  warmth: z.enum(['low', 'medium', 'high']).optional(),
  energy: z.enum(['low', 'medium', 'high']).optional(),
  emotion: z.string().min(1).optional(),
});

function optionalHook(name: keyof VoiceConfig) {
  return z
    .custom((value) => typeof value === 'function', {
      message: `${name} must be a function`,
    })
    .optional();
}

const voiceConfigSchema = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  access: z.record(z.unknown()),
  transport: z.object({
    provider: z.string().min(1),
    mode: z.string().optional(),
    audioFormat: z.string().optional(),
    options: z.record(z.unknown()).optional(),
  }),
  stt: z.object({
    provider: z.string().min(1),
    model: z.string().optional(),
    languages: z.array(z.string().min(1)).optional(),
    options: z.record(z.unknown()).optional(),
  }),
  transcript: z
    .object({ maxChars: z.number().finite().int().positive().safe().optional() })
    .optional(),
  interruptions: z.object({ whileWriting: z.enum(['queue', 'restart']).optional() }).optional(),
  tts: z.object({
    responseMode: z.enum(['sentence', 'reply']).optional(),
    provider: z.string().min(1),
    model: z.string().optional(),
    voiceId: z.string().optional(),
    locale: z.string().optional(),
    options: z.record(z.unknown()).optional(),
  }),
  brain: z.custom<VoiceBrain>(
    (value: unknown) =>
      typeof value === 'object' &&
      value !== null &&
      'run' in value &&
      typeof value.run === 'function',
    {
      message: 'brain.run must be a function',
    },
  ),
  instructions: z.array(z.string()).optional(),
  toneProfiles: z.record(deliveryToneSchema).optional(),
  resolveSttContext: optionalHook('resolveSttContext'),
  resolveTone: optionalHook('resolveTone'),
  onHearingRepair: optionalHook('onHearingRepair'),
  preprocessForTts: optionalHook('preprocessForTts'),
});

export function defineVoice(config: VoiceConfig): VoiceDefinition {
  const parsed = voiceConfigSchema.safeParse(config);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map(
        (issue: { path: Array<string | number>; message: string }) =>
          `${issue.path.join('.')}: ${issue.message}`,
      )
      .join('; ');
    throw new PlumbusError(ErrorCode.Validation, `defineVoice: ${detail}`, {
      reason: 'define_validation',
    });
  }

  const toneProfiles = normalizeToneProfiles(config.toneProfiles);

  return deepFreeze({
    ...config,
    instructions: config.instructions ?? [],
    toneProfiles,
    kind: 'voice' as const,
  });
}

function normalizeToneProfiles(
  toneProfiles: Record<ToneProfileId, DeliveryTone> | undefined,
): Record<ToneProfileId, DeliveryTone> {
  if (!toneProfiles) return {};
  const normalizedEntries = Object.entries(toneProfiles).map(([profileId, tone]) => [
    profileId,
    {
      ...tone,
      profile: tone.profile ?? profileId,
    },
  ]);
  return Object.fromEntries(normalizedEntries);
}
