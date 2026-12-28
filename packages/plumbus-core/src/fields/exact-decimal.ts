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

function rescale(value: Scaled, scale: number): bigint {
  return value.units * 10n ** BigInt(scale - value.scale);
}

/** Compare two plain decimal strings by value. */
export function compareDecimals(a: string, b: string): number {
  const left = toScaled(a);
  const right = toScaled(b);
  const scale = Math.max(left.scale, right.scale);
  const difference = rescale(left, scale) - rescale(right, scale);
  return difference < 0n ? -1 : difference > 0n ? 1 : 0;
}

/** Exact sum with `scale` decimals; `0` with `scale` decimals for no values. */
export function sumDecimals(values: readonly string[], scale: number): string {
  let units = 0n;
  for (const value of values) units += rescale(toScaled(value), scale);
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
