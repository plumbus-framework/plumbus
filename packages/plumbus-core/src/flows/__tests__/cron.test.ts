import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { ScheduleCatchUpPolicy } from '../../types/flow.js';
import { computeNextRun, validateSchedule } from '../cron.js';
import { planMissedSchedule } from '../scheduler.js';

const require = createRequire(import.meta.url);
const cronParser = require('cron-parser') as {
  parseExpression(
    expression: string,
    options: { currentDate: Date; tz?: string },
  ): { next(): { toDate(): Date } };
};

function expectedNext(cron: string, from: Date, tz?: string): Date {
  return cronParser.parseExpression(cron, { currentDate: from, tz }).next().toDate();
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
      const it = cronParser.parseExpression('*/1 * * * *', { currentDate: start, tz });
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
});
