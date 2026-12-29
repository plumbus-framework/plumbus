import { createRequire } from 'node:module';
import { z } from 'zod';
import { DataValidationError } from '../errors/index.js';
import { type FlowSchedule, ScheduleCatchUpPolicy } from '../types/flow.js';

const require = createRequire(import.meta.url);

interface CronParserModule {
  parseExpression(
    expression: string,
    options: { currentDate: Date; tz?: string },
  ): { next(): { toDate(): Date } };
}

let cachedCronParser: CronParserModule | undefined;
function getCronParser(): CronParserModule {
  if (!cachedCronParser) {
    cachedCronParser = require('cron-parser') as CronParserModule;
  }
  return cachedCronParser;
}

const MAX_TZ_FORMATTER_CACHE = 256;
const MAX_TZ_BUCKET_ZONES = 64;
const MAX_TZ_BUCKETS_PER_ZONE = 512;
const MAX_COMPILED_CRON_CACHE = 2_048;
const MAX_VALIDATED_SCHEDULE_CACHE = 4_096;

const MS_PER_MINUTE = 60_000;
const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;

interface TzOffsetBucket {
  constant: boolean;
  offsetMs: number;
}

const tzFormatterCache = new Map<string, Intl.DateTimeFormat>();
const tzDayCache = new Map<string, Map<number, TzOffsetBucket>>();
const tzHourCache = new Map<string, Map<number, TzOffsetBucket>>();

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): void {
  if (map.size >= maxSize && !map.has(key)) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function getTzFormatter(timezone: string): Intl.DateTimeFormat {
  let formatter = tzFormatterCache.get(timezone);
  if (!formatter) {
    try {
      formatter = new Intl.DateTimeFormat('en-US', {
        timeZone: timezone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      });
    } catch {
      throw new DataValidationError('Invalid schedule timezone', { timezone });
    }
    setBounded(tzFormatterCache, timezone, formatter, MAX_TZ_FORMATTER_CACHE);
  }
  return formatter;
}

let cachedSystemTzEnv: string | undefined;
let cachedSystemTzName: string | undefined;
function getSystemTimeZone(): string {
  const envTz = process.env.TZ ?? '';
  if (cachedSystemTzName !== undefined && cachedSystemTzEnv === envTz) {
    return cachedSystemTzName;
  }
  cachedSystemTzEnv = envTz;
  cachedSystemTzName = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return cachedSystemTzName;
}

function computeTzOffsetMs(formatter: Intl.DateTimeFormat, utcMs: number): number {
  const parts = formatter.formatToParts(utcMs);
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part) continue;
    switch (part.type) {
      case 'year':
        year = Number(part.value);
        break;
      case 'month':
        month = Number(part.value);
        break;
      case 'day':
        day = Number(part.value);
        break;
      case 'hour':
        hour = Number(part.value) % 24;
        break;
      case 'minute':
        minute = Number(part.value);
        break;
    }
  }
  const asUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  const floored = Math.floor(utcMs / MS_PER_MINUTE) * MS_PER_MINUTE;
  return asUtc - floored;
}

function getDayTzInfo(
  timezone: string,
  formatter: Intl.DateTimeFormat,
  utcDay: number,
): TzOffsetBucket {
  let zoneMap = tzDayCache.get(timezone);
  if (!zoneMap) {
    zoneMap = new Map<number, TzOffsetBucket>();
    setBounded(tzDayCache, timezone, zoneMap, MAX_TZ_BUCKET_ZONES);
  }
  let bucket = zoneMap.get(utcDay);
  if (!bucket) {
    const dayStart = utcDay * MS_PER_DAY;
    const oPrev = computeTzOffsetMs(formatter, dayStart - 2 * MS_PER_HOUR);
    const oStart = computeTzOffsetMs(formatter, dayStart);
    const oMid = computeTzOffsetMs(formatter, dayStart + 12 * MS_PER_HOUR);
    const oEnd = computeTzOffsetMs(formatter, dayStart + MS_PER_DAY);
    const oNext = computeTzOffsetMs(formatter, dayStart + MS_PER_DAY + 2 * MS_PER_HOUR);
    bucket = {
      constant: oPrev === oStart && oStart === oMid && oMid === oEnd && oEnd === oNext,
      offsetMs: oStart,
    };
    setBounded(zoneMap, utcDay, bucket, MAX_TZ_BUCKETS_PER_ZONE);
  }
  return bucket;
}

function getHourTzInfo(
  timezone: string,
  formatter: Intl.DateTimeFormat,
  utcHour: number,
): TzOffsetBucket {
  let zoneMap = tzHourCache.get(timezone);
  if (!zoneMap) {
    zoneMap = new Map<number, TzOffsetBucket>();
    setBounded(tzHourCache, timezone, zoneMap, MAX_TZ_BUCKET_ZONES);
  }
  let bucket = zoneMap.get(utcHour);
  if (!bucket) {
    const hourStart = utcHour * MS_PER_HOUR;
    const oPrev = computeTzOffsetMs(formatter, hourStart - 2 * MS_PER_HOUR);
    const oStart = computeTzOffsetMs(formatter, hourStart);
    const oNext = computeTzOffsetMs(formatter, hourStart + 2 * MS_PER_HOUR);
    bucket = {
      constant: oPrev === oStart && oStart === oNext,
      offsetMs: oStart,
    };
    setBounded(zoneMap, utcHour, bucket, MAX_TZ_BUCKETS_PER_ZONE);
  }
  return bucket;
}

function getStableTzOffset(
  timezone: string,
  formatter: Intl.DateTimeFormat,
  utcMs: number,
): number | null {
  const dayInfo = getDayTzInfo(timezone, formatter, Math.floor(utcMs / MS_PER_DAY));
  if (dayInfo.constant) return dayInfo.offsetMs;
  const hourInfo = getHourTzInfo(timezone, formatter, Math.floor(utcMs / MS_PER_HOUR));
  return hourInfo.constant ? hourInfo.offsetMs : null;
}

interface CompiledCron {
  minute: Uint8Array;
  hour: Uint8Array;
  dom: Uint8Array;
  month: Uint8Array;
  dow: Uint8Array;
  firstMinute: number;
  firstHour: number;
  firstMonth: number;
  domCount: number;
  dowWildcard: boolean;
}

const PREDEFINED_CRONS: Record<string, string> = {
  '@yearly': '0 0 1 1 *',
  '@monthly': '0 0 1 * *',
  '@weekly': '0 0 * * 0',
  '@daily': '0 0 * * *',
  '@hourly': '0 * * * *',
};

const MONTH_ALIASES: Record<string, number> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};

const DOW_ALIASES: Record<string, number> = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6,
};

const MAX_DAYS_PER_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;
const STANDARD_FIELD_RE = /^[,*\d/-]+$/;
const COMPILED_CRON_CACHE = new Map<string, CompiledCron | 'fallback'>();
const VALIDATED_SCHEDULE_CACHE = new Set<string>();

function parseStandardField(
  raw: string,
  min: number,
  max: number,
  aliases?: Record<string, number>,
  isDow = false,
): { mask: Uint8Array; count: number; rawCount: number; first: number } | 'fallback' | null {
  let value = raw;
  if (aliases) {
    value = value.replace(/[a-z]{3}/gi, (match) => {
      const mapped = aliases[match.toLowerCase()];
      return mapped !== undefined ? String(mapped) : match;
    });
  }
  if (/[LW#?]/i.test(value)) return 'fallback';
  if (!STANDARD_FIELD_RE.test(value)) return null;

  const maskSize = isDow ? 7 : max + 1;
  const mask = new Uint8Array(maskSize);
  const rawSeen = new Set<number>();

  const atoms = value.split(',');
  for (let i = 0; i < atoms.length; i++) {
    const atom = atoms[i];
    if (!atom) return null;
    const slashParts = atom.split('/');
    if (slashParts.length > 2) return null;
    let rangePart = slashParts[0] ?? '';
    const stepStr = slashParts[1];
    let step = 1;
    if (stepStr !== undefined) {
      if (!/^\d+$/.test(stepStr)) return null;
      step = Number(stepStr);
      if (!Number.isSafeInteger(step) || step <= 0) return null;
    }

    if (rangePart === '*') {
      rangePart = `${min}-${max}`;
    } else if (rangePart.includes('*')) {
      return null;
    }

    if (rangePart.includes('-')) {
      const bounds = rangePart.split('-');
      if (bounds.length !== 2 || !bounds[0] || !bounds[1]) return null;
      if (!/^\d+$/.test(bounds[0]) || !/^\d+$/.test(bounds[1])) return null;
      const start = Number(bounds[0]);
      const end = Number(bounds[1]);
      if (start < min || end > max || start > end) return null;
      // Delegate stepped DOW ranges ending at 7 to cron-parser for 100% parity
      if (isDow && end === 7 && step > 1) return 'fallback';
      if (isDow && end === 7) {
        rawSeen.add(0);
        mask[0] = 1;
      }
      for (let v = start; v <= end; v += step) {
        rawSeen.add(v);
        mask[isDow ? v % 7 : v] = 1;
      }
    } else {
      if (!/^\d+$/.test(rangePart)) return null;
      const start = Number(rangePart);
      if (start < min || start > max) return null;
      if (stepStr !== undefined) {
        if (isDow && max === 7 && step > 1) return 'fallback';
        if (isDow && max === 7) {
          rawSeen.add(0);
          mask[0] = 1;
        }
        for (let v = start; v <= max; v += step) {
          rawSeen.add(v);
          mask[isDow ? v % 7 : v] = 1;
        }
      } else {
        const mapped = isDow ? start % 7 : start;
        rawSeen.add(mapped);
        mask[mapped] = 1;
      }
    }
  }

  let count = 0;
  let first = -1;
  for (let v = 0; v < maskSize; v++) {
    if (mask[v] === 1) {
      count++;
      if (first === -1) first = v;
    }
  }
  if (count === 0 || first === -1) return null;
  return { mask, count, rawCount: rawSeen.size, first };
}

function compileCronExpression(cron: string): CompiledCron | 'fallback' {
  const cached = COMPILED_CRON_CACHE.get(cron);
  if (cached !== undefined) return cached;

  const trimmed = cron.trim();
  const expanded = PREDEFINED_CRONS[trimmed.toLowerCase()] ?? trimmed;
  const parts = expanded.split(/\s+/);
  if (parts.length !== 5) {
    setBounded(COMPILED_CRON_CACHE, cron, 'fallback', MAX_COMPILED_CRON_CACHE);
    return 'fallback';
  }

  const minute = parseStandardField(parts[0] ?? '', 0, 59);
  const hour = parseStandardField(parts[1] ?? '', 0, 23);
  const dom = parseStandardField(parts[2] ?? '', 1, 31);
  const month = parseStandardField(parts[3] ?? '', 1, 12, MONTH_ALIASES);
  const dow = parseStandardField(parts[4] ?? '', 0, 7, DOW_ALIASES, true);

  if (
    minute === 'fallback' ||
    hour === 'fallback' ||
    dom === 'fallback' ||
    month === 'fallback' ||
    dow === 'fallback'
  ) {
    setBounded(COMPILED_CRON_CACHE, cron, 'fallback', MAX_COMPILED_CRON_CACHE);
    return 'fallback';
  }
  if (!minute || !hour || !dom || !month || !dow) {
    // Let cron-parser throw or validate any edge syntax
    setBounded(COMPILED_CRON_CACHE, cron, 'fallback', MAX_COMPILED_CRON_CACHE);
    return 'fallback';
  }

  // Validate single-month max day-of-month (mirrors cron-parser _handleMaxDaysInMonth)
  if (month.count === 1) {
    const maxDays = MAX_DAYS_PER_MONTH[month.first - 1] ?? 31;
    if (dom.first > maxDays) {
      setBounded(COMPILED_CRON_CACHE, cron, 'fallback', MAX_COMPILED_CRON_CACHE);
      return 'fallback';
    }
    // Filter DOM values above maxDays to keep domCount identical to cron-parser
    let filteredDomCount = 0;
    for (let d = 1; d <= 31; d++) {
      if (dom.mask[d] === 1) {
        if (d > maxDays) dom.mask[d] = 0;
        else filteredDomCount++;
      }
    }
    dom.count = filteredDomCount;
  }

  const compiled: CompiledCron = {
    minute: minute.mask,
    hour: hour.mask,
    dom: dom.mask,
    month: month.mask,
    dow: dow.mask,
    firstMinute: minute.first,
    firstHour: hour.first,
    firstMonth: month.first,
    domCount: dom.count,
    dowWildcard: dow.rawCount === 8,
  };
  setBounded(COMPILED_CRON_CACHE, cron, compiled, MAX_COMPILED_CRON_CACHE);
  return compiled;
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInCalendarMonth(year: number, month: number): number {
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  return MAX_DAYS_PER_MONTH[month - 1] ?? 31;
}

// Sakamoto's algorithm: 0 = Sunday .. 6 = Saturday (no Date allocations).
const DOW_OFFSETS = [0, 3, 2, 5, 0, 3, 5, 1, 4, 6, 2, 4] as const;
function dayOfWeek(year: number, month: number, day: number): number {
  const y = month < 3 ? year - 1 : year;
  const offset = DOW_OFFSETS[month - 1] ?? 0;
  return (y + Math.floor(y / 4) - Math.floor(y / 100) + Math.floor(y / 400) + offset + day) % 7;
}

function nextSetBit(mask: Uint8Array, from: number, max: number): number {
  for (let i = from; i <= max; i++) {
    if (mask[i] === 1) return i;
  }
  return -1;
}

interface WallClockTime {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

function findNextWallClock(compiled: CompiledCron, startUtcMs: number): WallClockTime | null {
  const d = new Date(startUtcMs);
  let year = d.getUTCFullYear();
  let month = d.getUTCMonth() + 1;
  let day = d.getUTCDate();
  let hour = d.getUTCHours();
  let minute = d.getUTCMinutes();

  const maxYear = year + 100;
  for (let iter = 0; iter < 10_000; iter++) {
    if (year > maxYear) return null;

    // 1. Match month
    if (compiled.month[month] !== 1) {
      const nextMonth = nextSetBit(compiled.month, month + 1, 12);
      if (nextMonth === -1) {
        year++;
        month = compiled.firstMonth;
      } else {
        month = nextMonth;
      }
      day = 1;
      hour = compiled.firstHour;
      minute = compiled.firstMinute;
      continue;
    }

    // 2. Match day (exact cron-parser DOM/DOW wildcard + OR semantics)
    const maxDay = daysInCalendarMonth(year, month);
    if (day > maxDay) {
      month++;
      if (month > 12) {
        year++;
        month = 1;
      }
      day = 1;
      hour = compiled.firstHour;
      minute = compiled.firstMinute;
      continue;
    }

    const domMatch = compiled.dom[day] === 1;
    const dowMatch = compiled.dow[dayOfWeek(year, month, day)] === 1;
    const domWildcard = compiled.domCount >= (MAX_DAYS_PER_MONTH[month - 1] ?? 31);
    const dowWildcard = compiled.dowWildcard;

    const dayMatched =
      domWildcard && dowWildcard
        ? true
        : domWildcard
          ? dowMatch
          : dowWildcard
            ? domMatch
            : domMatch || dowMatch;

    if (!dayMatched) {
      day++;
      if (day > maxDay) {
        month++;
        if (month > 12) {
          year++;
          month = 1;
        }
        day = 1;
      }
      hour = compiled.firstHour;
      minute = compiled.firstMinute;
      continue;
    }

    // 3. Match hour
    if (compiled.hour[hour] !== 1) {
      const nextHour = nextSetBit(compiled.hour, hour + 1, 23);
      if (nextHour === -1) {
        day++;
        hour = compiled.firstHour;
        minute = compiled.firstMinute;
      } else {
        hour = nextHour;
        minute = compiled.firstMinute;
      }
      continue;
    }

    // 4. Match minute
    if (compiled.minute[minute] !== 1) {
      const nextMin = nextSetBit(compiled.minute, minute + 1, 59);
      if (nextMin === -1) {
        hour++;
        if (hour > 23) {
          day++;
          hour = compiled.firstHour;
        }
        minute = compiled.firstMinute;
      } else {
        minute = nextMin;
      }
      continue;
    }

    return { year, month, day, hour, minute };
  }
  return null;
}

function fallbackCronParser(cron: string, from: Date, timezone?: string): Date {
  try {
    return getCronParser()
      .parseExpression(cron, { currentDate: from, tz: timezone })
      .next()
      .toDate();
  } catch {
    throw new DataValidationError('Invalid cron expression', { cron });
  }
}

export const scheduleSchema = z
  .object({
    cron: z.string().min(1),
    timezone: z.string().optional(),
    firstRun: z.enum(['immediate', 'next']).optional(),
    overlap: z.enum(['allow', 'skip']).optional(),
    catchUpPolicy: z.enum([ScheduleCatchUpPolicy.Skip, ScheduleCatchUpPolicy.CatchUp]).optional(),
    preserveBacklog: z.boolean().optional(),
    until: z.union([z.date(), z.string().datetime({ offset: true })]).optional(),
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
  const fromMs = from.getTime();
  if (!Number.isFinite(fromMs)) throw new DataValidationError('Invalid schedule reference date');

  let formatter: Intl.DateTimeFormat | undefined;
  if (timezone) {
    formatter = getTzFormatter(timezone);
  }

  const interval = /^every:(\d+)([mhd])$/.exec(cron);
  if (interval) {
    const value = Number(interval[1]);
    const milliseconds =
      value *
      (interval[2] === 'm' ? MS_PER_MINUTE : interval[2] === 'h' ? MS_PER_HOUR : MS_PER_DAY);
    const next = new Date(fromMs + milliseconds);
    if (!Number.isSafeInteger(value) || value <= 0 || !Number.isFinite(next.getTime()))
      throw new DataValidationError('Invalid schedule interval', { cron });
    return next;
  }

  const compiled = compileCronExpression(cron);
  if (compiled === 'fallback') {
    return fallbackCronParser(cron, from, timezone);
  }

  const effectiveTz = timezone || getSystemTimeZone();
  const nextMinuteUtc = Math.floor(fromMs / MS_PER_MINUTE) * MS_PER_MINUTE + MS_PER_MINUTE;

  // Pure UTC fast path: zero Intl / Luxon allocations
  if (effectiveTz === 'UTC' || effectiveTz === 'Etc/UTC') {
    const match = findNextWallClock(compiled, nextMinuteUtc);
    if (!match) return fallbackCronParser(cron, from, timezone);
    return new Date(Date.UTC(match.year, match.month - 1, match.day, match.hour, match.minute));
  }

  // Timezone-aware fast path with cached per-day/per-hour offsets.
  // Any date within ±2h of a DST transition delegates to cron-parser for 100% parity.
  const tzFormatter = formatter ?? getTzFormatter(effectiveTz);
  const startOffset = getStableTzOffset(effectiveTz, tzFormatter, fromMs);
  if (startOffset === null) {
    return fallbackCronParser(cron, from, timezone);
  }

  const match = findNextWallClock(compiled, nextMinuteUtc + startOffset);
  if (!match) {
    return fallbackCronParser(cron, from, timezone);
  }

  const wallAsUtc = Date.UTC(match.year, match.month - 1, match.day, match.hour, match.minute);
  const approxTargetUtc = wallAsUtc - startOffset;
  const targetOffset = getStableTzOffset(effectiveTz, tzFormatter, approxTargetUtc);
  if (targetOffset === null) {
    return fallbackCronParser(cron, from, timezone);
  }

  const targetUtc = wallAsUtc - targetOffset;
  if (targetOffset !== startOffset) {
    const verifiedOffset = getStableTzOffset(effectiveTz, tzFormatter, targetUtc);
    if (verifiedOffset !== targetOffset || targetUtc <= fromMs) {
      return fallbackCronParser(cron, from, timezone);
    }
  } else if (targetUtc <= fromMs) {
    return fallbackCronParser(cron, from, timezone);
  }

  return new Date(targetUtc);
}

export function validateSchedule(schedule: FlowSchedule, flowName: string): void {
  const parsed = scheduleSchema.safeParse(schedule);
  if (!parsed.success)
    throw new DataValidationError('Invalid flow schedule', {
      flowName,
      issues: parsed.error.issues,
    });
  const cacheKey = `${schedule.cron}\0${schedule.timezone ?? ''}`;
  if (VALIDATED_SCHEDULE_CACHE.has(cacheKey)) return;
  try {
    computeNextRun(schedule.cron, new Date(), schedule.timezone);
  } catch {
    throw new DataValidationError('Invalid flow schedule expression or timezone', {
      flowName,
      cron: schedule.cron,
      timezone: schedule.timezone,
    });
  }
  if (VALIDATED_SCHEDULE_CACHE.size >= MAX_VALIDATED_SCHEDULE_CACHE) {
    const oldest = VALIDATED_SCHEDULE_CACHE.values().next().value;
    if (oldest !== undefined) VALIDATED_SCHEDULE_CACHE.delete(oldest);
  }
  VALIDATED_SCHEDULE_CACHE.add(cacheKey);
}
