import { ErrorCode, PlumbusError } from '@plumbus/core/errors';
import type { VoiceDefinition, VoiceProvidersConfig } from '@plumbus/voice/provider-kit';
import { validateVoiceProviders, type VoiceProviderRegistry } from '@plumbus/voice/session';

export function assertLiveKitTransport(
  registry: VoiceProviderRegistry,
  caller = 'LiveKit worker',
): VoiceProviderRegistry {
  if (registry.transport.has('livekit')) return registry;
  throw new PlumbusError(
    ErrorCode.DependencyViolation,
    `${caller} registry must include transport.livekit (LIVEKIT_TRANSPORT_REGISTRATION)`,
    { installPackage: '@plumbus/voice-livekit' },
  );
}

export function resolveLiveKitProviders(
  {
    voices,
    providers,
    registry,
  }: {
    voices: VoiceDefinition[];
    providers: VoiceProvidersConfig;
    registry?: VoiceProviderRegistry;
  },
  invalidProvidersMessage: string,
  caller = 'LiveKit worker',
): VoiceProviderRegistry {
  if (!registry) {
    throw new PlumbusError(
      ErrorCode.DependencyViolation,
      `${caller} requires an explicit registry (pass LIVEKIT_TRANSPORT_REGISTRATION and STT/TTS registrations via createProviderRegistry, or export voiceProviderRegistry from app/voice/registry.ts)`,
    );
  }
  assertLiveKitTransport(registry, caller);
  const validation = validateVoiceProviders({ voices, providers, registry });
  if (!validation.ok) {
    const detail = validation.issues.map((issue) => issue.message).join('; ');
    throw new PlumbusError(ErrorCode.Validation, `${invalidProvidersMessage}: ${detail}`);
  }
  return registry;
}
