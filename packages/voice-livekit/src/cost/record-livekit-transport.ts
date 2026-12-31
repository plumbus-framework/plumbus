import type { ExecutionContext } from '@plumbus/core';
import { recordVoiceCost } from '@plumbus/voice/session';
import { calculateLiveKitTransportUsage } from '../pricing.js';

export async function recordLiveKitTransportCost(
  ctx: Pick<ExecutionContext, 'ai'>,
  args: {
    sessionId: string;
    connectedAt: Date;
    disconnectedAt: Date;
    participantCount?: number;
    costContext?: Record<string, unknown>;
  },
): Promise<void> {
  await recordVoiceCost(ctx, {
    operation: 'transport',
    provider: 'livekit',
    model: 'livekit-cloud',
    ...calculateLiveKitTransportUsage(args),
    latencyMs: 0,
    costContext: {
      serviceArea: 'voice',
      operationName: 'voice.transport',
      relatedEntityId: args.sessionId,
      ...args.costContext,
    },
  });
}
