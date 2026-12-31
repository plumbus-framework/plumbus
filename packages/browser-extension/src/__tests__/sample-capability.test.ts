import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { makeCap } from './capability.js';
import { isZeroInputCapabilityInput, selectSampleCapability } from '../sample-capability.js';

describe('selectSampleCapability', () => {
  it('picks first zero-input query by stable name order', () => {
    const caps = [
      makeCap({ name: 'zQuery', input: z.object({ id: z.string() }) }),
      makeCap({ name: 'bQuery' }),
      makeCap({ name: 'aQuery', input: z.object({}) }),
    ];
    const sel = selectSampleCapability(caps);
    expect(sel.mode).toBe('zero-input');
    expect(sel.capability?.name).toBe('aQuery');
  });

  it('returns none when every query requires input', () => {
    const sel = selectSampleCapability([
      makeCap({ input: z.object({ id: z.string() }) }),
      makeCap({ name: 'other', kind: 'action', input: z.object({}) }),
    ]);
    expect(sel.mode).toBe('none');
  });

  it('rejects malformed object shapes', () => {
    expect(isZeroInputCapabilityInput({ _def: { typeName: 'ZodObject' } })).toBe(false);
    expect(isZeroInputCapabilityInput({ _def: { typeName: 'ZodObject', shape: () => null } })).toBe(
      false,
    );
  });

  it('accepts optional or defaulted fields', () => {
    const input = z.object({ q: z.string().optional().nullable(), page: z.number().default(1) });
    expect(isZeroInputCapabilityInput(input)).toBe(true);
  });

  it('does not treat non-object inputs as zero-input', () => {
    const sel = selectSampleCapability([makeCap({ input: z.string() })]);
    expect(sel.mode).toBe('none');
  });

  it('does not treat ZodEffects with required fields as zero-input', () => {
    const sel = selectSampleCapability([
      makeCap({
        input: z.object({ id: z.string() }).transform((v) => v),
      }),
    ]);
    expect(sel.mode).toBe('none');
  });
});
