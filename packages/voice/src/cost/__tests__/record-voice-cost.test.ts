import { mockAI } from '@plumbus/core/testing';
import { describe, expect, it, vi } from 'vitest';
import { recordVoiceCost } from '../record-voice-cost.js';

describe('recordVoiceCost', () => {
  it('records known pricing with costContext via explicit cost override', async () => {
    const ai = mockAI();
    const recordProviderCost = vi.spyOn(ai, 'recordProviderCost');

    const result = await recordVoiceCost(
      { ai },
      {
        operation: 'synthesize',
        provider: 'openai',
        model: 'tts-1',
        mediaUsage: { characters: 120 },
        latencyMs: 500,
        cost: 0.0018,
        costContext: {
          projectId: 'voice-project',
          serviceArea: 'voice',
          operationName: 'voice.tts',
          relatedEntityType: 'voice_session',
          relatedEntityId: 'session-1',
        },
      },
    );

    expect(result.pricingKnown).toBe(true);
    expect(result.cost).toBe(0.0018);
    expect(recordProviderCost).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: 'synthesize',
        provider: 'openai',
        model: 'tts-1',
        mediaUsage: { characters: 120 },
        cost: 0.0018,
        status: undefined,
      }),
      {
        projectId: 'voice-project',
        serviceArea: 'voice',
        operationName: 'voice.tts',
        relatedEntityType: 'voice_session',
        relatedEntityId: 'session-1',
      },
    );
  });

  it('records null cost for unknown models', async () => {
    const ai = mockAI();
    const recordProviderCost = vi.spyOn(ai, 'recordProviderCost');

    const result = await recordVoiceCost(
      { ai },
      {
        operation: 'transcribe',
        provider: 'custom-stt',
        model: 'unknown-model',
        mediaUsage: { audioInputSeconds: 30 },
        latencyMs: 100,
      },
    );

    expect(result.pricingKnown).toBe(false);
    expect(result.cost).toBeNull();
    expect(recordProviderCost).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'unknown-model',
        cost: null,
      }),
      undefined,
    );
  });

  it('forwards failed status and errorMessage', async () => {
    const ai = mockAI();
    const recordProviderCost = vi.spyOn(ai, 'recordProviderCost');

    await recordVoiceCost(
      { ai },
      {
        operation: 'transcribe',
        provider: 'soniox',
        model: 'soniox-stt',
        mediaUsage: { audioInputSeconds: 5 },
        latencyMs: 50,
        status: 'failed',
        errorMessage: 'upstream timeout',
      },
    );

    expect(recordProviderCost).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'failed',
        errorMessage: 'upstream timeout',
      }),
      undefined,
    );
  });
});
