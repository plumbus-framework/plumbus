import { ErrorCode, PlumbusError } from '@plumbus/core/errors';
import { z } from '@plumbus/core/zod';
import { describe, expect, it } from 'vitest';
import { createVoiceSessionBudget } from '../session-budget.js';

const referenceZodSchema = z.record(z.number().finite().nonnegative().optional());

describe('createVoiceSessionBudget', () => {
  it('enforces all configured caps and keeps state defensive', () => {
    const budget = createVoiceSessionBudget({
      maxConnectionMinutes: 10,
      maxParticipantMinutes: 20,
      maxAudioInputSeconds: 1,
      maxConcurrentStreams: 2,
      maxSttCharacters: 10,
    });

    expect(budget.check()).toEqual({ allowed: true });
    expect(budget.check({ connectionMinutes: 10.1 })).toEqual({
      allowed: false,
      reason: 'Voice session exceeded connection minute cap (10).',
    });
    expect(budget.check({ participantMinutes: 20.1 })).toEqual({
      allowed: false,
      reason: 'Voice session exceeded participant minute cap (20).',
    });
    expect(budget.check({ audioInputSeconds: 1.01 })).toEqual({
      allowed: false,
      reason: 'Voice session exceeded audio input cap (1).',
    });
    expect(budget.check({ concurrentStreams: 3 })).toEqual({
      allowed: false,
      reason: 'Voice session exceeded concurrent stream cap (2).',
    });
    expect(budget.check({ sttCharacters: 11 })).toEqual({
      allowed: false,
      reason: 'Voice session exceeded STT character cap (10).',
    });

    const recorded = budget.record({
      connectionMinutes: 2,
      participantMinutes: 4,
      audioInputSeconds: 0.5,
      concurrentStreams: 2,
      sttCharacters: 5,
    });
    expect(recorded).toEqual({
      connectionMinutes: 2,
      participantMinutes: 4,
      audioInputSeconds: 0.5,
      concurrentStreams: 2,
      sttCharacters: 5,
    });

    // Mutating returned snapshot must not mutate internal state.
    recorded.audioInputSeconds = 999;
    expect(budget.state.audioInputSeconds).toBe(0.5);

    // concurrentStreams tracks the high-water mark, not sum.
    budget.record({ concurrentStreams: 1 });
    expect(budget.state.concurrentStreams).toBe(2);
  });

  it('checkAndRecord atomically checks and records without mutating state on rejection', () => {
    const budget = createVoiceSessionBudget({ maxAudioInputSeconds: 0.5 });

    expect(budget.checkAndRecord?.({ audioInputSeconds: 0.2 })).toEqual({ allowed: true });
    expect(budget.state.audioInputSeconds).toBeCloseTo(0.2);

    expect(budget.checkAndRecord?.({ audioInputSeconds: 0.25 })).toEqual({ allowed: true });
    expect(budget.state.audioInputSeconds).toBeCloseTo(0.45);

    const rejected = budget.checkAndRecord?.({ audioInputSeconds: 0.1 });
    expect(rejected).toEqual({
      allowed: false,
      reason: 'Voice session exceeded audio input cap (0.5).',
    });
    expect(budget.state.audioInputSeconds).toBeCloseTo(0.45);

    const invalid = budget.checkAndRecord?.({ audioInputSeconds: -1 });
    expect(invalid).toEqual({ allowed: false, reason: 'Invalid voice usage' });
    expect(budget.state.audioInputSeconds).toBeCloseTo(0.45);
  });

  it('maintains exact validation parity with Zod z.record on adversarial inputs', () => {
    const budget = createVoiceSessionBudget({ maxAudioInputSeconds: 100 });
    const adversarialInputs: [string, unknown][] = [
      ['null', null],
      ['number', 123],
      ['string', '5'],
      ['boolean', true],
      ['function', () => {}],
      ['empty array', []],
      ['numeric array', [1, 2]],
      ['array with forged constructor', Object.assign([], { constructor: Object })],
      ['Date', new Date()],
      ['Map', new Map()],
      ['Set', new Set()],
      ['Promise', Promise.resolve()],
      ['NaN field', { audioInputSeconds: Number.NaN }],
      ['Infinity field', { audioInputSeconds: Number.POSITIVE_INFINITY }],
      ['-Infinity field', { audioInputSeconds: Number.NEGATIVE_INFINITY }],
      ['negative field', { audioInputSeconds: -1 }],
      ['string field', { audioInputSeconds: '5' }],
      ['null field', { audioInputSeconds: null }],
      ['extra string field', { extra: 'bad' }],
      ['extra valid number', { extra: 5 }],
      ['zero', { audioInputSeconds: 0 }],
      ['negative zero', { audioInputSeconds: -0 }],
      ['undefined field', { audioInputSeconds: undefined }],
      ['inherited bad prototype prop', Object.create({ bad: 'str' })],
      ['inherited negative prototype prop', Object.create({ audioInputSeconds: -1 })],
      ['inherited valid prototype prop', Object.create({ audioInputSeconds: 5 })],
      ['null-prototype valid', Object.assign(Object.create(null), { audioInputSeconds: 1 })],
      ['null-prototype invalid', Object.assign(Object.create(null), { audioInputSeconds: -1 })],
    ];

    for (const [label, input] of adversarialInputs) {
      const zodValid = referenceZodSchema.safeParse(input).success;
      const checkResult = budget.check(input as never);
      expect(checkResult.allowed, `check(${label})`).toBe(zodValid);

      const checkAndRecordResult = budget.checkAndRecord?.(input as never);
      expect(checkAndRecordResult?.allowed, `checkAndRecord(${label})`).toBe(zodValid);

      if (zodValid) {
        expect(() => createVoiceSessionBudget(input as never), `create(${label})`).not.toThrow();
        expect(() => budget.record(input as never), `record(${label})`).not.toThrow();
      } else {
        expect(checkResult.reason, `check(${label}) reason`).toBe('Invalid voice usage');
        expect(() => createVoiceSessionBudget(input as never), `create(${label})`).toThrow(
          PlumbusError,
        );
        try {
          budget.record(input as never);
          expect.unreachable(`record(${label}) should have thrown`);
        } catch (error) {
          expect(error).toBeInstanceOf(PlumbusError);
          expect((error as PlumbusError).code).toBe(ErrorCode.Validation);
          expect((error as PlumbusError).message).toBe('Invalid voice usage');
        }
      }
    }
  });
});
