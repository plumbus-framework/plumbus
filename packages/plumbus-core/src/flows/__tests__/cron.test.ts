import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { ScheduleCatchUpPolicy } from '../../types/flow.js';
import { computeNextRun, validateSchedule } from '../cron.js';
import { planMissedSchedule } from '../scheduler.js';

const require = createRequire(import.meta.url);
const { CronExpressionParser } = require('cron-parser') as {
  CronExpressionParser: {
    parse(
      expression: string,
      options: { currentDate: Date; tz?: string },
    ): { next(): { toDate(): Date } };
  };
};

function expectedNext(cron: string, from: Date, tz?: string): Date {
  return CronExpressionParser.parse(cron, { currentDate: from, tz }).next().toDate();
}

describe('cron evaluator parity with cron-parser', () => {
  const timezones = ['UTC', 'America/New_York', 'Europe/London', 'Asia/Tokyo', 'Asia/Kolkata'];

  const standardExpressions = [
    '* * * * *',
    '*/5 * * * *',
    '*/15 * * * *',
    '*/30 * * * *',
    '0 * * * *',
    '5/15 * * * *',
    '5-35/15 * * * *',
    '0 0 * * *',
    '0 1 * * *',
    '30 1 * * *',
    '0 2 * * *',
    '30 2 * * *',
    '0 9 * * *',
    '0 0 31 * *',
    '0 0 29 2 *',
    '0 0 15 * 1',
    '0 0 15 * 0-6',
    '0 0 15 * *',
    '0 0 1-31 * 1',
    '0 0 * * 7',
    '0 0 * * SUN',
    '0 0 * * MON-FRI',
    '0 0 * * 5-7',
    '0 0 * * 5-7/2',
    '0 0 1 JAN,JUN,DEC *',
    '@hourly',
    '@daily',
    '@weekly',
    '@monthly',
    '@yearly',
  ];

  const keyDates = [
    new Date('2026-01-01T00:00:00.000Z'),
    new Date('2026-01-01T00:00:00.001Z'),
    new Date('2026-01-01T00:00:59.999Z'),
    new Date('2026-01-31T00:00:00.000Z'),
    new Date('2026-02-28T23:59:00.000Z'),
    // Spring-forward America/New_York (2026-03-08)
    new Date('2026-03-07T15:00:00.000Z'),
    new Date('2026-03-08T06:00:00.000Z'),
    new Date('2026-03-08T06:45:00.000Z'),
    new Date('2026-03-08T07:00:00.000Z'),
    // Spring-forward Europe/London (2026-03-29)
    new Date('2026-03-29T00:30:00.000Z'),
    new Date('2026-03-29T01:00:00.000Z'),
    // Fall-back Europe/London (2026-10-25)
    new Date('2026-10-25T00:30:00.000Z'),
    new Date('2026-10-25T01:00:00.000Z'),
    // Fall-back America/New_York (2026-11-01)
    new Date('2026-11-01T04:30:00.000Z'),
    new Date('2026-11-01T05:00:00.000Z'),
    new Date('2026-11-01T05:30:00.000Z'),
    new Date('2026-11-01T06:00:00.000Z'),
    // Leap year & century non-leap year (2096 -> 2104)
    new Date('2028-02-28T23:59:00.000Z'),
    new Date('2028-02-29T00:00:00.000Z'),
    new Date('2096-02-29T05:00:00.000Z'),
  ];

  it.each(timezones)('matches cron-parser across all standard expressions in %s', (tz) => {
    for (const expr of standardExpressions) {
      for (const from of keyDates) {
        expect(computeNextRun(expr, from, tz).getTime()).toBe(
          expectedNext(expr, from, tz).getTime(),
        );
      }
    }
  });

  it('falls back seamlessly to cron-parser for 6-field and non-standard L/W/#/? syntax', () => {
    const from = new Date('2026-01-15T10:00:00.000Z');
    const nonStandard = ['*/10 * * * * *', '0 0 L * *', '0 0 * * 5L', '0 0 ? * MON'];
    for (const expr of nonStandard) {
      for (const tz of ['UTC', 'America/New_York']) {
        expect(computeNextRun(expr, from, tz).getTime()).toBe(
          expectedNext(expr, from, tz).getTime(),
        );
      }
    }
  });

  it('matches cron-parser across DST spring-forward and fall-back windows', () => {
    const tz = 'America/New_York';
    // Exact tick-by-tick parity with cron-parser across 3-hour windows spanning both DST transitions
    for (const startIso of ['2026-03-08T05:30:00Z', '2026-11-01T04:30:00Z']) {
      const start = new Date(startIso);
      const it = CronExpressionParser.parse('*/1 * * * *', { currentDate: start, tz });
      const expected: number[] = [];
      for (let i = 0; i < 180; i++) expected.push(it.next().toDate().getTime());

      const first = computeNextRun('*/1 * * * *', start, tz);
      const end = new Date(expected[expected.length - 1] ?? start.getTime());
      const plan = planMissedSchedule({
        cron: '*/1 * * * *',
        nextRunAt: first,
        now: end,
        policy: ScheduleCatchUpPolicy.CatchUp,
        maxCatchUp: 180,
        timezone: tz,
      });
      expect(plan.slots.map((d) => d.getTime())).toEqual(expected);
    }
  }, 15_000);

  it('handles 10,000-tick backlogs across DST spring-forward and fall-back transitions', () => {
    const tz = 'America/New_York';
    for (const startIso of ['2026-03-07T00:00:00Z', '2026-10-31T00:00:00Z']) {
      const start = new Date(startIso);
      const first = computeNextRun('*/1 * * * *', start, tz);
      const end = new Date(first.getTime() + 9_999 * 60_000);
      const plan = planMissedSchedule({
        cron: '*/1 * * * *',
        nextRunAt: first,
        now: end,
        policy: ScheduleCatchUpPolicy.CatchUp,
        maxCatchUp: 10_000,
        timezone: tz,
      });
      expect(plan.slots).toHaveLength(10_000);
      expect(plan.slots[0]?.getTime()).toBe(first.getTime());
      expect(plan.slots[9_999]?.getTime()).toBe(end.getTime());
      for (let i = 1; i < plan.slots.length; i++) {
        expect((plan.slots[i]?.getTime() ?? 0) - (plan.slots[i - 1]?.getTime() ?? 0)).toBe(60_000);
      }
    }
  }, 15_000);

  it('rejects invalid expressions, impossible dates, invalid timezones, and invalid reference dates', () => {
    const from = new Date('2026-01-01T00:00:00Z');
    expect(() => computeNextRun('* * * * *', new Date('invalid'))).toThrow(
      'Invalid schedule reference date',
    );
    expect(() => computeNextRun('* * * * *', from, 'Mars/Olympus')).toThrow(
      'Invalid schedule timezone',
    );
    for (const bad of [
      'not-a-cron',
      'every:0m',
      'every:0h',
      '5junk * * * *',
      '* * * * 9',
      '0 0 30 2 *',
      '0 0 31 4 *',
      '0 0 * * 6-1',
      '*/0 * * * *',
      '1,,2 * * * *',
    ]) {
      expect(() => computeNextRun(bad, from, 'UTC')).toThrow();
    }
  });

  it('matches cron-parser on DOM/DOW wildcard edge cases (non-full ranges & full DOW lists)', () => {
    // cron-parser 5: only a bare `*` or `?` leaves a day field unrestricted, and two restricted
    // ones are alternatives.
    const cases: [string, string, string][] = [
      ['0 0 2-31 * *', '2026-03-31T23:59:00.000Z', '2026-04-02T00:00:00.000Z'],
      ['0 0 3-31 * *', '2026-01-31T23:59:00.000Z', '2026-02-03T00:00:00.000Z'],
      ['0 0 2-31 * 1', '2026-03-31T23:59:00.000Z', '2026-04-02T00:00:00.000Z'],
      ['0 0 3-31 * 1', '2026-01-31T23:59:00.000Z', '2026-02-02T00:00:00.000Z'],
      ['0 0 15 * 0-7', '2026-01-04T01:23:00.000Z', '2026-01-05T00:00:00.000Z'],
      ['0 0 15 * 0-6', '2026-01-04T01:23:00.000Z', '2026-01-05T00:00:00.000Z'],
      ['0 0 15 * */1', '2026-01-04T01:23:00.000Z', '2026-01-05T00:00:00.000Z'],
      ['0 0 15 * ?', '2026-01-04T01:23:00.000Z', '2026-01-15T00:00:00.000Z'],
    ];
    for (const [expr, fromIso, expectedIso] of cases) {
      const from = new Date(fromIso);
      const actual = computeNextRun(expr, from, 'UTC');
      const reference = expectedNext(expr, from, 'UTC');
      expect(actual.toISOString(), `${expr} from ${fromIso}`).toBe(expectedIso);
      expect(actual.getTime(), `${expr} parity with cron-parser`).toBe(reference.getTime());
    }
  });

  it('rejects expressions cron-parser rejects (like @HOURLY) consistently across non-DST and DST dates', () => {
    const dates = [
      new Date('2026-01-15T12:00:00.000Z'), // non-DST
      new Date('2026-03-08T06:45:00.000Z'), // US spring-forward DST
      new Date('2026-11-01T05:30:00.000Z'), // US fall-back DST
    ];
    // A duplicate day of week (0 and 7 are both Sunday) is refused by cron-parser 5.
    for (const bad of ['@HOURLY', '@DAILY', ' @hourly ', '0 0 31 4,6 *', '0 0 15 * 0-6,7']) {
      for (const tz of ['UTC', 'America/New_York']) {
        for (const from of dates) {
          expect(() => expectedNext(bad, from, tz)).toThrow();
          expect(() => computeNextRun(bad, from, tz)).toThrow();
        }
      }
    }
  });

  it('matches cron-parser across randomized differential cron expressions and timezones', () => {
    // Deterministic xorshift32 PRNG for reproducible differential fuzzing
    let seed = 0x5eed1234;
    const rand = () => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return (seed >>> 0) / 0x100000000;
    };
    const pick = <T>(arr: readonly T[]): T => arr[Math.floor(rand() * arr.length)] as T;

    const minutePool = ['*', '0', '15', '*/5', '*/15', '5-35/10', '0,30', '7,23,59'];
    const hourPool = ['*', '0', '1', '2', '3', '*/4', '9-17', '0,12,23'];
    const domPool = [
      '*',
      '?',
      '1',
      '15',
      '28',
      '29',
      '30',
      '31',
      '1-31',
      '2-31',
      '3-31',
      '1-30',
      '1,15',
      '*/5',
    ];
    const monthPool = ['*', '1', '2', '4', '12', '1-6', 'JAN,JUN,DEC', '*/3', '2,4,6'];
    const dowPool = [
      '*',
      '?',
      '*/1',
      '0',
      '1',
      '7',
      '0-6',
      '0-7',
      '0-6,7',
      '0-6,0',
      'MON-FRI',
      '5-7',
      '5-7/2',
      '1,3,5',
      '1,1,1,1,1,1,1,1',
    ];
    const tzPool = ['UTC', 'America/New_York', 'Europe/Berlin', 'Asia/Tokyo', 'Asia/Kolkata'];
    const datePool = [
      new Date('2026-01-04T01:23:00.000Z'),
      new Date('2026-01-31T23:59:00.000Z'),
      new Date('2026-02-28T23:59:00.000Z'),
      new Date('2026-03-08T06:30:00.000Z'),
      new Date('2026-03-29T00:30:00.000Z'),
      new Date('2026-03-31T23:59:00.000Z'),
      new Date('2026-10-25T00:30:00.000Z'),
      new Date('2026-11-01T05:15:00.000Z'),
      new Date('2028-02-28T23:59:00.000Z'),
    ];

    for (let i = 0; i < 250; i++) {
      const expr = `${pick(minutePool)} ${pick(hourPool)} ${pick(domPool)} ${pick(monthPool)} ${pick(dowPool)}`;
      const tz = pick(tzPool);
      const from = pick(datePool);

      let expectedMs: number | undefined;
      let expectedErr = false;
      try {
        expectedMs = expectedNext(expr, from, tz).getTime();
      } catch {
        expectedErr = true;
      }

      if (expectedErr) {
        expect(
          () => computeNextRun(expr, from, tz),
          `expected throw for ${expr} (${tz})`,
        ).toThrow();
      } else {
        expect(
          computeNextRun(expr, from, tz).getTime(),
          `mismatch for "${expr}" in ${tz} from ${from.toISOString()}`,
        ).toBe(expectedMs);
      }
    }
  });

  it('never caches `H` fields, which cron-parser draws anew on every parse, but caches THU', () => {
    const from = new Date('2026-01-15T00:00:00.000Z');
    const minutes = new Set<number>();
    for (let i = 0; i < 60; i++) {
      minutes.add(computeNextRun('H 12 * * *', from, 'UTC').getUTCMinutes());
    }
    expect(minutes.size).toBeGreaterThan(1);
    expect(computeNextRun('0 12 * * THU', from, 'UTC')).toEqual(
      expectedNext('0 12 * * THU', from, 'UTC'),
    );
  });

  it('caches validated (cron, timezone) pairs cleanly in validateSchedule', () => {
    expect(() =>
      validateSchedule({ cron: '*/15 * * * *', timezone: 'America/New_York' }, 'flow-1'),
    ).not.toThrow();
    // Second call hits validation cache
    expect(() =>
      validateSchedule({ cron: '*/15 * * * *', timezone: 'America/New_York' }, 'flow-2'),
    ).not.toThrow();
    expect(() =>
      validateSchedule({ cron: '*/15 * * * *', timezone: 'Invalid/Zone' }, 'flow-3'),
    ).toThrow('Invalid flow schedule expression or timezone');
  });

  it('never collides empty string timezone "" with omitted timezone undefined in either order', () => {
    const from = new Date('2026-01-15T12:00:00.000Z');
    // Match cron-parser parity: empty string timezone is rejected, undefined succeeds
    expect(() => expectedNext('*/7 * * * *', from, '')).toThrow();
    expect(() => computeNextRun('*/7 * * * *', from, '')).toThrow();
    expect(computeNextRun('*/7 * * * *', from, undefined).getTime()).toBe(
      expectedNext('*/7 * * * *', from, undefined).getTime(),
    );

    // Order 1: omitted (undefined) cached first, then empty string "" must still be rejected
    expect(() => validateSchedule({ cron: '*/7 * * * *' }, 'flow-undef-first')).not.toThrow();
    expect(() =>
      validateSchedule({ cron: '*/7 * * * *', timezone: '' }, 'flow-empty-second'),
    ).toThrow('Invalid flow schedule expression or timezone');

    // Order 2: empty string "" rejected first, then omitted (undefined) succeeds, then "" still rejected
    expect(() =>
      validateSchedule({ cron: '*/11 * * * *', timezone: '' }, 'flow-empty-first'),
    ).toThrow('Invalid flow schedule expression or timezone');
    expect(() => validateSchedule({ cron: '*/11 * * * *' }, 'flow-undef-second')).not.toThrow();
    expect(() =>
      validateSchedule({ cron: '*/11 * * * *', timezone: '' }, 'flow-empty-third'),
    ).toThrow('Invalid flow schedule expression or timezone');
  });
});
