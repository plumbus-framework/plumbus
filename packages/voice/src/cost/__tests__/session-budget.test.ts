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

  it('snapshots each usage and config property once so changing getters cannot cause TOCTOU', () => {
    let configReads = 0;
    const budget = createVoiceSessionBudget({
      get maxAudioInputSeconds() {
        configReads += 1;
        return configReads === 1 ? 1 : 1000;
      },
    });
    expect(configReads).toBe(1);
    expect(budget.config.maxAudioInputSeconds).toBe(1);

    // Getter returns 0.01 on first read, 10 on second read: check() must read once.
    let checkReads = 0;
    const checkUsage = {
      get audioInputSeconds() {
        checkReads += 1;
        return checkReads === 1 ? 0.01 : 10;
      },
    };
    expect(budget.check(checkUsage)).toEqual({ allowed: true });
    expect(checkReads).toBe(1);

    // Getter returns 10 on first read, 0.01 on second read: check() must reject using the first read.
    let rejectReads = 0;
    const rejectUsage = {
      get audioInputSeconds() {
        rejectReads += 1;
        return rejectReads === 1 ? 10 : 0.01;
      },
    };
    expect(budget.check(rejectUsage)).toEqual({
      allowed: false,
      reason: 'Voice session exceeded audio input cap (1).',
    });
    expect(rejectReads).toBe(1);

    // Getter returns 0.25 on first read, 10 on second read: record() must read once and apply 0.25.
    let recordReads = 0;
    const recordUsage = {
      get audioInputSeconds() {
        recordReads += 1;
        return recordReads === 1 ? 0.25 : 10;
      },
    };
    const recorded = budget.record(recordUsage);
    expect(recordReads).toBe(1);
    expect(recorded.audioInputSeconds).toBeCloseTo(0.25);
    expect(budget.state.audioInputSeconds).toBeCloseTo(0.25);
  });

  it('rejects thenable usage and config objects via Zod validation', () => {
    const budget = createVoiceSessionBudget({ maxAudioInputSeconds: 100 });
    class CustomThenable {
      then() {}
      catch() {}
    }
    const thenables: [string, unknown][] = [
      ['enumerable thenable', { then() {} }],
      ['class promise-like (prototype then/catch)', new CustomThenable()],
      [
        'non-enumerable then/catch object',
        Object.defineProperties({}, { then: { value: () => {} }, catch: { value: () => {} } }),
      ],
      [
        'usage with then method',
        {
          audioInputSeconds: 1,
          then() {},
        },
      ],
    ];

    for (const [label, thenable] of thenables) {
      expect(referenceZodSchema.safeParse(thenable).success, `zod(${label})`).toBe(false);
      expect(budget.check(thenable as never), `check(${label})`).toEqual({
        allowed: false,
        reason: 'Invalid voice usage',
      });
      expect(() => budget.record(thenable as never), `record(${label})`).toThrow(PlumbusError);
      expect(() => createVoiceSessionBudget(thenable as never), `create(${label})`).toThrow(
        PlumbusError,
      );
    }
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
      ['enumerable thenable', { then() {} }],
      ['non-enumerable thenable', Object.defineProperty({}, 'then', { value: () => {} })],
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
