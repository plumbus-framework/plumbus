import { createRequire } from 'node:module';
import { z } from 'zod';
import { DataValidationError } from '../errors/index.js';
import { type FlowSchedule, ScheduleCatchUpPolicy } from '../types/flow.js';

const require = createRequire(import.meta.url);
export const scheduleSchema = z
  .object({
    cron: z.string().min(1),
    timezone: z.string().optional(),
    firstRun: z.enum(['immediate', 'next']).optional(),
    overlap: z.enum(['allow', 'skip']).optional(),
    plane: z.enum(['spine', 'tenants']).optional(),
    catchUpPolicy: z
      .enum([
        ScheduleCatchUpPolicy.Skip,
        ScheduleCatchUpPolicy.RunOnce,
        ScheduleCatchUpPolicy.CatchUp,
      ])
      .optional(),
    preserveBacklog: z.boolean().optional(),
    until: z.union([z.date(), z.iso.datetime({ offset: true })]).optional(),
  })
  .strict()
  .refine(
    (schedule) =>
      schedule.preserveBacklog !== true || schedule.catchUpPolicy === ScheduleCatchUpPolicy.CatchUp,
    { path: ['preserveBacklog'], message: "preserveBacklog needs catchUpPolicy: 'catch-up'" },
  );

/** The schedule's inclusive end, when it has one. */
export function scheduleEnd(schedule: FlowSchedule): Date | undefined {
  return schedule.until === undefined ? undefined : new Date(schedule.until);
}
export function computeNextRun(cron: string, from: Date, timezone?: string): Date {
  if (!Number.isFinite(from.getTime()))
    throw new DataValidationError('Invalid schedule reference date');
  if (timezone) {
    try {
      new Intl.DateTimeFormat('en', { timeZone: timezone }).format(from);
    } catch {
      throw new DataValidationError('Invalid schedule timezone', { timezone });
    }
  }
  const interval = /^every:(\d+)([mhd])$/.exec(cron);
  if (interval) {
    const value = Number(interval[1]);
    const milliseconds =
      value * (interval[2] === 'm' ? 60000 : interval[2] === 'h' ? 3600000 : 86400000);
    const next = new Date(from.getTime() + milliseconds);
    if (!Number.isSafeInteger(value) || value <= 0 || !Number.isFinite(next.getTime()))
      throw new DataValidationError('Invalid schedule interval', { cron });
    return next;
  }
  try {
    // cron-parser 5 (GHSA-r9w7-75q6-r884: unbounded cron field expansion, fixed in 5.10.1): `CronExpressionParser.parse`
    // replaces 4.x's `parseExpression`, with the same options.
    const { CronExpressionParser } = require('cron-parser') as {
      CronExpressionParser: {
        parse(
          expression: string,
          options: { currentDate: Date; tz?: string },
        ): { next(): { toDate(): Date } };
      };
    };
    return CronExpressionParser.parse(cron, { currentDate: from, tz: timezone }).next().toDate();
  } catch {
    throw new DataValidationError('Invalid cron expression', { cron });
  }
}
export function validateSchedule(schedule: FlowSchedule, flowName: string): void {
  const parsed = scheduleSchema.safeParse(schedule);
  if (!parsed.success)
    throw new DataValidationError('Invalid flow schedule', {
      flowName,
      issues: parsed.error.issues,
    });
  try {
    computeNextRun(schedule.cron, new Date(), schedule.timezone);
  } catch {
    throw new DataValidationError('Invalid flow schedule expression or timezone', {
      flowName,
      cron: schedule.cron,
      timezone: schedule.timezone,
    });
  }
}
