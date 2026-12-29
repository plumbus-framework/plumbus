import { describe, expect, it } from 'vitest';
import { averageDecimals, compareDecimals, sumDecimals } from '../exact-decimal.js';

/** Reference BigInt-scaled implementation matching the original exact-decimal algorithm. */
function refToScaled(value: string): { units: bigint; scale: number } {
  const [whole = '0', fraction = ''] = value.replace('-', '').split('.');
  const units = BigInt(`${whole}${fraction}`);
  return { units: value.startsWith('-') ? -units : units, scale: fraction.length };
}

function refCompareDecimals(a: string, b: string): number {
  const left = refToScaled(a);
  const right = refToScaled(b);
  const scale = Math.max(left.scale, right.scale);
  const diff =
    left.units * 10n ** BigInt(scale - left.scale) -
    right.units * 10n ** BigInt(scale - right.scale);
  return diff < 0n ? -1 : diff > 0n ? 1 : 0;
}

function refSumDecimals(values: readonly string[], scale: number): string {
  let units = 0n;
  for (const value of values) {
    const scaled = refToScaled(value);
    units += scaled.units * 10n ** BigInt(scale - scaled.scale);
  }
  const digits = (units < 0n ? -units : units).toString().padStart(scale + 1, '0');
  const point = digits.length - scale;
  return `${units < 0n ? '-' : ''}${digits.slice(0, point)}${scale > 0 ? `.${digits.slice(point)}` : ''}`;
}

function makeRng(initialSeed: number) {
  let state = initialSeed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  };
}

function randomDecimal(nextInt: () => number): string {
  const kind = nextInt() % 12;
  if (kind === 0) return '0';
  if (kind === 1) return '-0';
  if (kind === 2) return '+0';
  if (kind === 3) return '-0.000';
  if (kind === 4) return '0.00';

  const signRoll = nextInt() % 5;
  const sign = signRoll === 0 ? '-' : signRoll === 1 ? '+' : '';
  const leadZeros = '0'.repeat(nextInt() % 4);
  const trailZeros = '0'.repeat(nextInt() % 4);

  if (kind === 5) {
    // Huge 50-digit arbitrary-precision number
    let whole = '';
    for (let i = 0; i < 50; i++) whole += String(nextInt() % 10);
    let frac = '';
    const fracLen = nextInt() % 20;
    for (let i = 0; i < fracLen; i++) frac += String(nextInt() % 10);
    return fracLen > 0
      ? `${sign}${leadZeros}${whole}.${frac}${trailZeros}`
      : `${sign}${leadZeros}${whole}`;
  }

  if (kind === 6) {
    // Leading-dot fraction like .05 or -.500
    const fracLen = 1 + (nextInt() % 8);
    let frac = '';
    for (let i = 0; i < fracLen; i++) frac += String(nextInt() % 10);
    return `${sign}.${frac}${trailZeros}`;
  }

  if (kind === 7) {
    // Trailing-dot whole like 12. or -0012.
    return `${sign}${leadZeros}${nextInt() % 100_000}.`;
  }

  // Standard mixed-scale decimal
  const whole = String(nextInt() % 1_000_000);
  const hasFrac = nextInt() % 3 !== 0;
  if (!hasFrac) return `${sign}${leadZeros}${whole}`;
  const fracLen = 1 + (nextInt() % 6);
  let frac = '';
  for (let i = 0; i < fracLen; i++) frac += String(nextInt() % 10);
  return `${sign}${leadZeros}${whole}.${frac}${trailZeros}`;
}

function captureError(fn: () => unknown): { name: string; message: string } | undefined {
  try {
    fn();
    return undefined;
  } catch (err) {
    return err instanceof Error
      ? { name: err.name, message: err.message }
      : { name: typeof err, message: String(err) };
  }
}

describe('compareDecimals', () => {
  it('handles zeros, signs, leading/trailing zeros, and huge arbitrary-precision decimals', () => {
    // Zero equivalences
    const zeros = [
      '0',
      '-0',
      '+0',
      '0.0',
      '-0.000',
      '+0.0000',
      '0000.0000',
      '-000.00',
      '.0',
      '-.00',
      '0.',
    ];
    for (const a of zeros) {
      for (const b of zeros) {
        expect(compareDecimals(a, b)).toBe(0);
      }
      expect(compareDecimals(a, '0.0000000000000000000000000000000001')).toBe(-1);
      expect(compareDecimals(a, '-0.0000000000000000000000000000000001')).toBe(1);
      expect(compareDecimals('0.0000000000000000000000000000000001', a)).toBe(1);
      expect(compareDecimals('-0.0000000000000000000000000000000001', a)).toBe(-1);
    }

    // Leading and trailing zeros
    expect(compareDecimals('00012.30', '12.3')).toBe(0);
    expect(compareDecimals('12.3000', '12.3')).toBe(0);
    expect(compareDecimals('+00012.300', '12.30')).toBe(0);
    expect(compareDecimals('-00012.300', '-12.3')).toBe(0);
    expect(compareDecimals('12.', '12.000')).toBe(0);
    expect(compareDecimals('.5', '0.500')).toBe(0);
    expect(compareDecimals('-.5', '-0.50')).toBe(0);

    // Negative magnitude flip
    expect(compareDecimals('-10', '-9.99')).toBe(-1);
    expect(compareDecimals('-1.2', '-1.21')).toBe(1);
    expect(compareDecimals('-0.005', '-0.05')).toBe(1);
    expect(compareDecimals('0.005', '0.05')).toBe(-1);

    // Huge 50+ digit numbers differing at the 50th digit
    const bigA = `${'9'.repeat(49)}1.${'0'.repeat(49)}1`;
    const bigB = `${'9'.repeat(49)}1.${'0'.repeat(49)}2`;
    const bigC = `${'9'.repeat(49)}2.${'0'.repeat(49)}1`;
    expect(compareDecimals(bigA, bigA)).toBe(0);
    expect(compareDecimals(bigA, bigB)).toBe(-1);
    expect(compareDecimals(bigB, bigA)).toBe(1);
    expect(compareDecimals(`-${bigA}`, `-${bigB}`)).toBe(1);
    expect(compareDecimals(bigB, bigC)).toBe(-1);
    expect(compareDecimals(`-${bigB}`, `-${bigC}`)).toBe(1);
  });

  it('matches the BigInt-scaled oracle across 10,000 randomized pairs', () => {
    const nextInt = makeRng(0xdec1a1);
    const pool: string[] = [];
    for (let i = 0; i < 400; i++) {
      pool.push(randomDecimal(nextInt));
    }
    // Include deliberate near-equal pairs (same whole, slightly different frac or zero padding)
    for (let i = 0; i < 50; i++) {
      const base = `${nextInt() % 2 === 0 ? '-' : ''}${nextInt() % 10_000}.${String(nextInt() % 1_000).padStart(3, '0')}`;
      pool.push(base, `${base}00`, base.replace(/^(-?)/, '$1000'));
    }

    for (let i = 0; i < 10_000; i++) {
      const a = pool[nextInt() % pool.length] ?? '0';
      const b = i % 20 === 0 ? a : (pool[nextInt() % pool.length] ?? '0');
      const expected = refCompareDecimals(a, b);
      const actual = compareDecimals(a, b);
      if (actual !== expected) {
        expect.unreachable(
          `Mismatch for (${JSON.stringify(a)}, ${JSON.stringify(b)}): got ${actual}, expected ${expected}`,
        );
      }
    }
  });

  it('produces bit-identical sort output on 2,000 signed NUMERIC(12,2) values', () => {
    const nextInt = makeRng(42);
    const values: string[] = [];
    for (let i = 0; i < 2_000; i++) {
      const r = nextInt();
      const neg = r % 5 === 0 ? '-' : '';
      const whole = r % 1_000_000;
      const frac = String(r % 100).padStart(2, '0');
      values.push(`${neg}${whole}.${frac}`);
    }
    const fastSorted = values.slice().sort(compareDecimals);
    const refSorted = values.slice().sort(refCompareDecimals);
    expect(fastSorted).toEqual(refSorted);
  });

  it('throws identical error types and messages on invalid inputs, including when a === b', () => {
    const invalidInputs = [
      'abc',
      '1e5',
      '1.2e-3',
      'NaN',
      'Infinity',
      '-Infinity',
      '12.3a',
      '1_000',
      '++1',
      '+',
      '+.',
      '--abc',
    ];

    for (const bad of invalidInputs) {
      // Equal invalid strings must NOT short-circuit to 0.
      const eqActual = captureError(() => compareDecimals(bad, bad));
      const eqExpected = captureError(() => refCompareDecimals(bad, bad));
      expect(eqActual).toBeDefined();
      expect(eqActual).toEqual(eqExpected);
      expect(eqActual?.name).toBe('SyntaxError');

      // Invalid first argument.
      expect(captureError(() => compareDecimals(bad, '1.00'))).toEqual(
        captureError(() => refCompareDecimals(bad, '1.00')),
      );

      // Invalid second argument.
      expect(captureError(() => compareDecimals('1.00', bad))).toEqual(
        captureError(() => refCompareDecimals('1.00', bad)),
      );
    }

    // Degenerate non-canonical strings preserve exact fallback parity with the reference.
    for (const weird of ['', '-', '.', '1.2.3', ' 12 ', '+-1', '-+1']) {
      expect(compareDecimals(weird, '0')).toBe(refCompareDecimals(weird, '0'));
      expect(compareDecimals('0', weird)).toBe(refCompareDecimals('0', weird));
      expect(compareDecimals(weird, weird)).toBe(refCompareDecimals(weird, weird));
    }
  });
});

describe('sumDecimals', () => {
  it('returns formatted zero for empty arrays across scales', () => {
    expect(sumDecimals([], 0)).toBe('0');
    expect(sumDecimals([], 2)).toBe('0.00');
    expect(sumDecimals([], 10)).toBe('0.0000000000');
  });

  it('matches BigInt reference across mixed scales, signs, and formatting', () => {
    const inputs = [
      '1',
      '2.5',
      '0.05',
      '-3.55',
      '+10',
      '000.50',
      '.25',
      '-.25',
      '12.',
      '-0',
      '+0.00',
      '-0.00',
      '999999.99',
      '-1000000.01',
    ];
    expect(sumDecimals(inputs, 2)).toBe(refSumDecimals(inputs, 2));
    expect(sumDecimals(inputs, 6)).toBe(refSumDecimals(inputs, 6));
    expect(sumDecimals(inputs, 10)).toBe(refSumDecimals(inputs, 10));
    expect(sumDecimals(inputs, 18)).toBe(refSumDecimals(inputs, 18));
  });

  it('stays exact across safe-integer flush boundaries (> Number.MAX_SAFE_INTEGER)', () => {
    // Each entry is 999999999.99 -> 99,999,999,999 scaled units (11 digits, uses fast path).
    // 100,000 entries = ~1e16 scaled units (> Number.MAX_SAFE_INTEGER = 9.007e15), exercising multiple flushes.
    const positiveBurst = Array.from({ length: 100_000 }, (_, i) =>
      i % 2 === 0 ? '999999999.99' : '999999999.98',
    );
    expect(sumDecimals(positiveBurst, 2)).toBe(refSumDecimals(positiveBurst, 2));

    const negativeBurst = positiveBurst.map((v) => `-${v}`);
    expect(sumDecimals(negativeBurst, 2)).toBe(refSumDecimals(negativeBurst, 2));

    // Positive/negative cancellation across multiple flushes (exceeds +MAX_SAFE_INTEGER then cancels back).
    const cancelledAcrossFlushes = [...positiveBurst, ...negativeBurst, '0.07'];
    expect(sumDecimals(cancelledAcrossFlushes, 2)).toBe('0.07');
    expect(sumDecimals(cancelledAcrossFlushes, 2)).toBe(refSumDecimals(cancelledAcrossFlushes, 2));

    // Interleaved multi-flush bursts that cross both positive and negative flush thresholds.
    const interleaved = [
      ...positiveBurst.slice(0, 60_000),
      ...negativeBurst.slice(0, 60_000),
      ...negativeBurst.slice(0, 60_000),
      ...positiveBurst.slice(0, 60_000),
      '-123.45',
    ];
    expect(sumDecimals(interleaved, 2)).toBe('-123.45');
    expect(sumDecimals(interleaved, 2)).toBe(refSumDecimals(interleaved, 2));

    // Mix of huge 50-digit values and fast-path values
    const mixedHuge = [
      '12345678901234567890123456789012345678901234567890.12',
      '0.88',
      '-12345678901234567890123456789012345678901234567890.00',
      '42.5',
      '-0.50',
    ];
    expect(sumDecimals(mixedHuge, 2)).toBe(refSumDecimals(mixedHuge, 2));
    expect(sumDecimals(mixedHuge, 20)).toBe(refSumDecimals(mixedHuge, 20));
  });

  it('throws TypeError on sparse arrays and undefined elements in sumDecimals and averageDecimals', () => {
    const sparse: string[] = [];
    sparse[1] = '2.00';
    const withUndefined = ['1.00', undefined as unknown as string];

    const expectedSparseErr = captureError(() => refSumDecimals(sparse, 2));
    const expectedUndefErr = captureError(() => refSumDecimals(withUndefined, 2));
    expect(expectedSparseErr?.name).toBe('TypeError');
    expect(expectedUndefErr?.name).toBe('TypeError');

    expect(captureError(() => sumDecimals(sparse, 2))).toEqual(expectedSparseErr);
    expect(captureError(() => sumDecimals(withUndefined, 2))).toEqual(expectedUndefErr);
    expect(captureError(() => averageDecimals(sparse, 2))).toEqual(expectedSparseErr);
    expect(captureError(() => averageDecimals(withUndefined, 2))).toEqual(expectedUndefErr);
  });

  it('matches BigInt reference error behavior for negative scale diff and invalid inputs', () => {
    expect(captureError(() => sumDecimals(['1.234'], 2))).toEqual(
      captureError(() => refSumDecimals(['1.234'], 2)),
    );
    expect(captureError(() => sumDecimals(['1.234'], 2))?.name).toBe('RangeError');

    expect(captureError(() => sumDecimals(['1.00', 'abc'], 2))).toEqual(
      captureError(() => refSumDecimals(['1.00', 'abc'], 2)),
    );
    expect(captureError(() => sumDecimals(['1.00', 'abc'], 2))?.name).toBe('SyntaxError');
  });
});
