import { createTestContext, mockAI } from '@plumbus/core/testing';
import { describe, expect, it } from 'vitest';
import { recordLiveKitTransportCost } from '../cost/record-livekit-transport.js';
import { calculateLiveKitTransportUsd } from '../pricing.js';

describe('recordLiveKitTransportCost', () => {
  it('records a transport row with participant minutes on session teardown', async () => {
    const recorded: unknown[] = [];
    const ctx = createTestContext({
      ai: {
        ...mockAI(),
        async recordProviderCost(record) {
          recorded.push(record);
        },
      },
    });

    await recordLiveKitTransportCost(ctx, {
      sessionId: 'livekit:voice:worker:abc',
      connectedAt: new Date('2026-01-01T00:00:00.000Z'),
      disconnectedAt: new Date('2026-01-01T00:02:00.000Z'),
      participantCount: 2,
    });

    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      operation: 'transport',
      provider: 'livekit',
      model: 'livekit-cloud',
      mediaUsage: {
        connectionMinutes: 2,
        participantMinutes: 4,
      },
      // 4 participant-minutes × $0.0005 (LiveKit Cloud Ship-tier overage rate).
      cost: 0.002,
    });
  });

  it('defaults to two participants and clamps reversed intervals to zero', () => {
    const start = new Date(0);
    const end = new Date(30_000);
    expect(calculateLiveKitTransportUsd({ connectedAt: start, disconnectedAt: end })).toBe(0.0005);
    expect(calculateLiveKitTransportUsd({ connectedAt: end, disconnectedAt: start })).toBe(0);
  });

  it('calculates LiveKit transport USD from wall-clock participant minutes', () => {
    expect(
      calculateLiveKitTransportUsd({
        connectedAt: new Date('2026-01-01T00:00:00.000Z'),
        disconnectedAt: new Date('2026-01-01T00:02:00.000Z'),
        participantCount: 2,
      }),
    ).toBe(0.002);
  });
});
