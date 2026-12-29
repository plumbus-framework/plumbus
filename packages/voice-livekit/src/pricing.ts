import type { VoicePricingEntry } from '@plumbus/voice/session';

export const LIVEKIT_VOICE_PRICING: VoicePricingEntry = {
  model: 'livekit-cloud',
  operation: 'transport',
  unit: 'participantMinutes',
  // LiveKit Cloud WebRTC participant-minute overage rate, Ship tier ($0.0005;
  // Scale is $0.0004). Below each plan's included monthly allotment (5k–1.5M
  // minutes) the marginal cost is $0 — this records the overage rate. A
  // self-hosted agent joining the room bills as an ordinary participant.
  usdPerUnit: 0.0005,
};

interface LiveKitTransportUsageArgs {
  connectedAt: Date;
  disconnectedAt: Date;
  participantCount?: number;
}

export function calculateLiveKitTransportUsd(args: LiveKitTransportUsageArgs): number {
  return calculateLiveKitTransportUsage(args).cost;
}

export function calculateLiveKitTransportUsage(args: LiveKitTransportUsageArgs) {
  const wallClockMinutes = Math.max(
    0,
    (args.disconnectedAt.getTime() - args.connectedAt.getTime()) / 60_000,
  );
  const participantMinutes = wallClockMinutes * (args.participantCount ?? 2);
  return {
    mediaUsage: { connectionMinutes: wallClockMinutes, participantMinutes },
    cost:
      participantMinutes <= 0 ? 0 : roundUsd(participantMinutes * LIVEKIT_VOICE_PRICING.usdPerUnit),
  };
}

function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}
