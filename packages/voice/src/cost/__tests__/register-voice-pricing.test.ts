import { createTestContext } from '@plumbus/core/testing';
import { afterEach, describe, expect, it } from 'vitest';
import {
  fakeSttRegistration,
  fakeTtsRegistration,
} from '../../providers/__tests__/fake-registrations.js';
import { createProviderRegistry } from '../../providers/registry.js';
import { recordVoiceCost } from '../record-voice-cost.js';
import {
  calculateVoiceCost,
  lookupVoicePricing,
  registerVoicePricing,
  resetRegisteredVoicePricing,
} from '../voice-pricing.js';

const sonioxPricing = {
  model: 'soniox-stt',
  operation: 'transcribe' as const,
  unit: 'audioInputSeconds' as const,
  usdPerUnit: 0.0001667,
};

const deepdubPricing = {
  model: 'deepdub-phantom-x',
  operation: 'synthesize' as const,
  unit: 'characters' as const,
  usdPerUnit: 0.000024,
};

describe('registerVoicePricing', () => {
  afterEach(() => {
    resetRegisteredVoicePricing();
  });

  it('registers pricing from createProviderRegistry registrations', () => {
    createProviderRegistry({
      stt: { soniox: { ...fakeSttRegistration('soniox'), pricing: sonioxPricing } },
      tts: { deepdub: { ...fakeTtsRegistration('deepdub'), pricing: deepdubPricing } },
    });

    expect(lookupVoicePricing('soniox-stt')).toEqual(sonioxPricing);
    expect(lookupVoicePricing('deepdub-phantom-x')).toEqual(deepdubPricing);
    expect(calculateVoiceCost('soniox-stt', { audioInputSeconds: 22 })).toBeCloseTo(0.003667, 5);
    expect(calculateVoiceCost('deepdub-phantom-x', { characters: 49 })).toBeCloseTo(0.001176, 5);
  });

  it('lets recordVoiceCost compute USD for registered add-on models', async () => {
    registerVoicePricing([sonioxPricing, deepdubPricing]);
    const ctx = createTestContext();

    const stt = await recordVoiceCost(ctx, {
      operation: 'transcribe',
      provider: 'soniox',
      model: 'soniox-stt',
      mediaUsage: { audioInputSeconds: 22 },
      latencyMs: 0,
    });
    const tts = await recordVoiceCost(ctx, {
      operation: 'synthesize',
      provider: 'deepdub',
      model: 'deepdub-phantom-x',
      mediaUsage: { characters: 49 },
      latencyMs: 0,
    });

    expect(stt.pricingKnown).toBe(true);
    expect(stt.cost).toBeCloseTo(0.003667, 5);
    expect(tts.pricingKnown).toBe(true);
    expect(tts.cost).toBeCloseTo(0.001176, 5);
  });

  it('estimates audio seconds from characters for per-minute-audio pricing', () => {
    // Direct-utterance paths (hearing repair, replay) know the text but not the
    // audio duration; vendors billed per minute of generated audio publish
    // ~1,000 characters ≈ 1 minute of speech.
    registerVoicePricing({
      model: 'deepdub-phantom-x',
      operation: 'synthesize',
      unit: 'audioOutputSeconds',
      usdPerUnit: 0.1 / 60,
    });

    // 2,000 characters ≈ 2 minutes = 120 seconds.
    expect(calculateVoiceCost('deepdub-phantom-x', { characters: 2000 })).toBeCloseTo(0.2, 5);
    // An exact duration always wins over the estimate.
    expect(
      calculateVoiceCost('deepdub-phantom-x', { audioOutputSeconds: 60, characters: 2000 }),
    ).toBeCloseTo(0.1, 5);
  });
});
