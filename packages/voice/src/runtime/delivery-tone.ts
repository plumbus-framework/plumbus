import type { ExecutionContext } from '@plumbus/core';
import type {
  DeliveryTone,
  ToneProfileId,
  VoiceDefinition,
  VoiceResolveToneArgs,
  VoiceResolveToneResult,
} from '../types/voice.js';

export interface ResolvedDeliveryTone {
  profileId?: ToneProfileId;
  tone?: DeliveryTone;
}

export async function resolveDeliveryTone(
  ctx: ExecutionContext,
  voice: VoiceDefinition,
  args: VoiceResolveToneArgs,
): Promise<ResolvedDeliveryTone> {
  if (!voice.resolveTone) return { tone: undefined };

  const resolved = await voice.resolveTone(ctx, args);
  return normalizeResolvedTone(voice, resolved);
}

export function normalizeResolvedTone(
  voice: VoiceDefinition,
  resolved: VoiceResolveToneResult,
): ResolvedDeliveryTone {
  if (!resolved) return { tone: undefined };

  const override = typeof resolved === 'string' ? { profile: resolved } : resolved;
  const profileId = override.profile;
  const baseTone = profileId ? voice.toneProfiles[profileId] : undefined;
  return { profileId, tone: { ...baseTone, ...override } };
}
