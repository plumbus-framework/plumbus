import { z } from 'zod';
import { DataValidationError } from '../errors/index.js';
import type { DecimalFieldDescriptor, FieldDescriptor } from '../types/fields.js';

/** Digits of an exact decimal: `precision` in all, `scale` of them after the point. */
export interface DecimalSize {
  precision: number;
  scale: number;
}

/** PostgreSQL's limit for a declared `NUMERIC` precision. */
export const MAX_DECIMAL_PRECISION = 1_000;

/** Throws unless PostgreSQL accepts `NUMERIC(precision, scale)` and the scale is not negative. */
export function assertDecimalSize(size: { precision?: unknown; scale?: unknown }): void {
  const { precision, scale } = size;
  if (
    !Number.isInteger(precision) ||
    !Number.isInteger(scale) ||
    (precision as number) < 1 ||
    (precision as number) > MAX_DECIMAL_PRECISION ||
    (scale as number) < 0 ||
    (scale as number) > (precision as number)
  ) {
    throw new DataValidationError(
      `field.decimal needs both precision (1 to ${MAX_DECIMAL_PRECISION}) and scale (0 to precision) as whole numbers, or neither`,
      { precision, scale },
    );
  }
}

/** The size of an exact decimal field; `undefined` for any other field, floating point included. */
export function exactDecimalSize(descriptor: FieldDescriptor | undefined): DecimalSize | undefined {
  if (descriptor?.type !== 'decimal') return undefined;
  const { precision, scale } = descriptor as DecimalFieldDescriptor;
  return precision !== undefined && scale !== undefined ? { precision, scale } : undefined;
}

/** The exact decimal fields of an entity, by name. */
export function exactDecimalFields(
  fields: Record<string, FieldDescriptor>,
): Map<string, DecimalSize> {
  const found = new Map<string, DecimalSize>();
  for (const [name, descriptor] of Object.entries(fields)) {
    const size = exactDecimalSize(descriptor);
    if (size) found.set(name, size);
  }
  return found;
}

const DECIMAL_TEXT = /^(-?)(\d+)(?:\.(\d+))?$/;

/**
 * `value` as PostgreSQL returns it from `NUMERIC(precision, scale)`: no leading zeros, and
 * exactly `scale` decimals. `undefined` when it is not a plain decimal string or does not fit
 * without rounding. A JavaScript number is refused: it may have lost digits already.
 */
export function normalizeDecimal(value: unknown, size: DecimalSize): string | undefined {
  if (typeof value !== 'string') return undefined;
  const match = DECIMAL_TEXT.exec(value);
  if (!match) return undefined;
  const whole = (match[2] ?? '').replace(/^0+/, '');
  const fraction = (match[3] ?? '').replace(/0+$/, '');
  if (fraction.length > size.scale || whole.length > size.precision - size.scale) return undefined;
  const digits = `${whole || '0'}${size.scale > 0 ? `.${fraction.padEnd(size.scale, '0')}` : ''}`;
  return match[1] && (whole || fraction) ? `-${digits}` : digits;
}

/** {@link normalizeDecimal}, or a `DataValidationError` naming the field. */
export function requireDecimal(
  value: unknown,
  size: DecimalSize,
  where: { entity: string; field: string },
): string {
  const normalized = normalizeDecimal(value, size);
  if (normalized !== undefined) return normalized;
  throw new DataValidationError(
    typeof value === 'string'
      ? `"${where.entity}.${where.field}" is NUMERIC(${size.precision},${size.scale}): the value is not a plain decimal, or does not fit without rounding`
      : `"${where.entity}.${where.field}" is an exact decimal and takes a string, not a ${typeof value}`,
    { ...where, precision: size.precision, scale: size.scale },
  );
}

/** An exact decimal as `units / 10^scale`. */
interface Scaled {
  units: bigint;
  scale: number;
}

function toScaled(value: string): Scaled {
  const [whole = '0', fraction = ''] = value.replace('-', '').split('.');
  const units = BigInt(`${whole}${fraction}`);
  return { units: value.startsWith('-') ? -units : units, scale: fraction.length };
}

function toText({ units, scale }: Scaled): string {
  const digits = (units < 0n ? -units : units).toString().padStart(scale + 1, '0');
  const point = digits.length - scale;
  return `${units < 0n ? '-' : ''}${digits.slice(0, point)}${scale > 0 ? `.${digits.slice(point)}` : ''}`;
}

const POW10_BIGINT: readonly bigint[] = [
  1n,
  10n,
  100n,
  1_000n,
  10_000n,
  100_000n,
  1_000_000n,
  10_000_000n,
  100_000_000n,
  1_000_000_000n,
  10_000_000_000n,
  100_000_000_000n,
  1_000_000_000_000n,
];

const POW10_NUMBER: readonly number[] = [
  1, 10, 100, 1_000, 10_000, 100_000, 1_000_000, 10_000_000, 100_000_000, 1_000_000_000,
  10_000_000_000, 100_000_000_000, 1_000_000_000_000,
];

// Values with at most 12 scaled decimal digits have |scaled| < 10^12, so accumulating into a
// JS safe integer and flushing above 4.5e15 stays strictly below Number.MAX_SAFE_INTEGER
// (9.007e15) with zero precision loss.
const MAX_FAST_SCALED_DIGITS = 12;
const SAFE_SUM_FLUSH_LIMIT = 4_500_000_000_000_000;

function rescale(value: Scaled, scale: number): bigint {
  return value.units * 10n ** BigInt(scale - value.scale);
}

function compareDecimalsScaled(a: string, b: string): number {
  const left = toScaled(a);
  const right = toScaled(b);
  const scale = Math.max(left.scale, right.scale);
  const difference = rescale(left, scale) - rescale(right, scale);
  return difference < 0n ? -1 : difference > 0n ? 1 : 0;
}

function isPlainDecimal(value: string): boolean {
  const len = value.length;
  if (len === 0) return false;
  let i = 0;
  const first = value.charCodeAt(0);
  if (first === 45 || first === 43) {
    i = 1;
    if (len === 1) return false;
  }
  let seenDot = false;
  let seenDigit = false;
  for (; i < len; i++) {
    const c = value.charCodeAt(i);
    if (c >= 48 && c <= 57) {
      seenDigit = true;
    } else if (c === 46 && !seenDot) {
      seenDot = true;
    } else {
      return false;
    }
  }
  return seenDigit;
}

/** Compare two plain decimal strings by value. */
export function compareDecimals(a: string, b: string): number {
  if (a === b) {
    if (isPlainDecimal(a)) return 0;
    return compareDecimalsScaled(a, b);
  }

  // Single-pass ASCII validation + normalization for `a` (zero allocations).
  const aLen = a.length;
  if (aLen === 0) return compareDecimalsScaled(a, b);
  let aStart = 0;
  const aFirst = a.charCodeAt(0);
  const aNeg = aFirst === 45;
  if (aNeg || aFirst === 43) {
    aStart = 1;
    if (aLen === 1) return compareDecimalsScaled(a, b);
  }
  let aWholeStart = -1;
  let aDot = -1;
  let aFracEnd = -1;
  let aHasDigit = false;
  for (let i = aStart; i < aLen; i++) {
    const c = a.charCodeAt(i);
    if (c >= 48 && c <= 57) {
      aHasDigit = true;
      if (aDot === -1) {
        if (aWholeStart === -1 && c !== 48) aWholeStart = i;
      } else if (c !== 48) {
        aFracEnd = i + 1;
      }
    } else if (c === 46 && aDot === -1) {
      aDot = i;
    } else {
      return compareDecimalsScaled(a, b);
    }
  }
  if (!aHasDigit) return compareDecimalsScaled(a, b);

  // Single-pass ASCII validation + normalization for `b` (zero allocations).
  const bLen = b.length;
  if (bLen === 0) return compareDecimalsScaled(a, b);
  let bStart = 0;
  const bFirst = b.charCodeAt(0);
  const bNeg = bFirst === 45;
  if (bNeg || bFirst === 43) {
    bStart = 1;
    if (bLen === 1) return compareDecimalsScaled(a, b);
  }
  let bWholeStart = -1;
  let bDot = -1;
  let bFracEnd = -1;
  let bHasDigit = false;
  for (let i = bStart; i < bLen; i++) {
    const c = b.charCodeAt(i);
    if (c >= 48 && c <= 57) {
      bHasDigit = true;
      if (bDot === -1) {
        if (bWholeStart === -1 && c !== 48) bWholeStart = i;
      } else if (c !== 48) {
        bFracEnd = i + 1;
      }
    } else if (c === 46 && bDot === -1) {
      bDot = i;
    } else {
      return compareDecimalsScaled(a, b);
    }
  }
  if (!bHasDigit) return compareDecimalsScaled(a, b);

  const aZero = aWholeStart === -1 && aFracEnd === -1;
  const bZero = bWholeStart === -1 && bFracEnd === -1;
  if (aZero && bZero) return 0;
  if (aZero) return bNeg ? 1 : -1;
  if (bZero) return aNeg ? -1 : 1;
  if (aNeg !== bNeg) return aNeg ? -1 : 1;

  const sign = aNeg ? -1 : 1;
  const aWholeEnd = aDot === -1 ? aLen : aDot;
  const bWholeEnd = bDot === -1 ? bLen : bDot;
  const aWholeLen = aWholeStart === -1 ? 0 : aWholeEnd - aWholeStart;
  const bWholeLen = bWholeStart === -1 ? 0 : bWholeEnd - bWholeStart;
  if (aWholeLen !== bWholeLen) {
    return aWholeLen < bWholeLen ? -sign : sign;
  }
  for (let i = 0; i < aWholeLen; i++) {
    const ca = a.charCodeAt(aWholeStart + i);
    const cb = b.charCodeAt(bWholeStart + i);
    if (ca !== cb) return ca < cb ? -sign : sign;
  }

  const aFracStart = aDot === -1 ? 0 : aDot + 1;
  const bFracStart = bDot === -1 ? 0 : bDot + 1;
  const aFracLen = aFracEnd === -1 ? 0 : aFracEnd - aFracStart;
  const bFracLen = bFracEnd === -1 ? 0 : bFracEnd - bFracStart;
  const minFrac = aFracLen < bFracLen ? aFracLen : bFracLen;
  for (let i = 0; i < minFrac; i++) {
    const ca = a.charCodeAt(aFracStart + i);
    const cb = b.charCodeAt(bFracStart + i);
    if (ca !== cb) return ca < cb ? -sign : sign;
  }
  if (aFracLen !== bFracLen) {
    return aFracLen < bFracLen ? -sign : sign;
  }
  return 0;
}

/** Exact sum with `scale` decimals; `0` with `scale` decimals for no values. */
export function sumDecimals(values: readonly string[], scale: number): string {
  let units = 0n;
  let safeUnits = 0;
  const allowSafeInt = Number.isInteger(scale) && scale >= 0 && scale <= MAX_FAST_SCALED_DIGITS;

  for (let idx = 0; idx < values.length; idx++) {
    const value = values[idx];
    if (typeof value !== 'string') {
      units += rescale(toScaled(value as unknown as string), scale);
      continue;
    }
    const len = value.length;
    if (len === 0) {
      units += rescale(toScaled(value), scale);
      continue;
    }

    const first = value.charCodeAt(0);
    const neg = first === 45;
    const start = neg || first === 43 ? 1 : 0;
    if (start === len) {
      units += rescale(toScaled(value), scale);
      continue;
    }

    let dot = -1;
    let valid = true;
    let digits = 0;
    let acc = 0;
    for (let i = start; i < len; i++) {
      const c = value.charCodeAt(i);
      if (c >= 48 && c <= 57) {
        digits += 1;
        if (digits <= MAX_FAST_SCALED_DIGITS) {
          acc = acc * 10 + (c - 48);
        }
      } else if (c === 46 && dot === -1) {
        dot = i;
      } else {
        valid = false;
        break;
      }
    }

    if (!valid || digits === 0) {
      units += rescale(toScaled(value), scale);
      continue;
    }

    const fracLen = dot === -1 ? 0 : len - dot - 1;
    const diff = scale - fracLen;
    if (diff < 0) {
      units += rescale(toScaled(value), scale);
      continue;
    }

    if (allowSafeInt && digits + diff <= MAX_FAST_SCALED_DIGITS) {
      const factor = POW10_NUMBER[diff] ?? 1;
      const scaled = acc * factor;
      safeUnits += neg ? -scaled : scaled;
      if (safeUnits > SAFE_SUM_FLUSH_LIMIT || safeUnits < -SAFE_SUM_FLUSH_LIMIT) {
        units += BigInt(safeUnits);
        safeUnits = 0;
      }
      continue;
    }

    const raw =
      dot === -1 ? BigInt(value) : BigInt(`${value.slice(start, dot)}${value.slice(dot + 1)}`);
    const signed = dot === -1 ? raw : neg ? -raw : raw;
    if (diff === 0) {
      units += signed;
    } else {
      const factor = POW10_BIGINT[diff];
      units += factor !== undefined ? signed * factor : signed * 10n ** BigInt(diff);
    }
  }

  if (safeUnits !== 0) {
    units += BigInt(safeUnits);
  }
  return toText({ units, scale });
}

/** Position of the first base-10000 digit and its value, as PostgreSQL stores a numeric. */
function leadingGroup(value: Scaled): { weight: number; digit: number } {
  const text = toText({ units: value.units < 0n ? -value.units : value.units, scale: value.scale });
  const [whole = '', fraction = ''] = text.split('.');
  const padded = whole.padStart(Math.ceil(whole.length / 4) * 4, '0');
  const groups = [
    ...(padded.match(/.{4}/g) ?? []),
    ...(fraction.padEnd(Math.ceil(fraction.length / 4) * 4, '0').match(/.{4}/g) ?? []),
  ].map(Number);
  const first = groups.findIndex((group) => group !== 0);
  return first < 0
    ? { weight: 0, digit: 0 }
    : { weight: padded.length / 4 - 1 - first, digit: groups[first] ?? 0 };
}

/**
 * Average as PostgreSQL's `AVG(numeric)` returns it: at least 16 significant digits, rounded
 * half away from zero. `null` for no values.
 */
export function averageDecimals(values: readonly string[], scale: number): string | null {
  if (values.length === 0) return null;
  const total = toScaled(sumDecimals(values, scale));
  const count: Scaled = { units: BigInt(values.length), scale: 0 };
  // PostgreSQL's select_div_scale().
  const dividend = leadingGroup(total);
  const divisor = leadingGroup(count);
  const weight = dividend.weight - divisor.weight - (dividend.digit <= divisor.digit ? 1 : 0);
  const resultScale = Math.min(Math.max(16 - weight * 4, scale, 0), MAX_DECIMAL_PRECISION);
  const numerator = rescale(total, Math.max(resultScale, total.scale));
  const magnitude = numerator < 0n ? -numerator : numerator;
  const quotient = (magnitude * 2n + count.units) / (count.units * 2n);
  return toText({ units: numerator < 0n ? -quotient : quotient, scale: resultScale });
}

/**
 * Zod schema for an exact decimal in capability inputs and outputs: a string that fits
 * `NUMERIC(precision, scale)`. Pair it with `field.decimal({ precision, scale })`; generated
 * JSON Schemas and MCP tools describe it as a string with a pattern.
 */
export function decimalString(size: DecimalSize): z.ZodString {
  assertDecimalSize(size);
  const wholeDigits = size.precision - size.scale;
  const whole = wholeDigits === 0 ? '0' : `(0|[1-9][0-9]{0,${wholeDigits - 1}})`;
  const fraction = size.scale === 0 ? '' : `(\\.[0-9]{1,${size.scale}})?`;
  return z
    .string()
    .regex(
      new RegExp(`^-?${whole}${fraction}$`),
      `Must be a decimal string with at most ${wholeDigits} digits before and ${size.scale} after the point`,
    );
}
