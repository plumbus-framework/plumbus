import { describe, expect, it } from 'vitest';
import { hashPayload, MAX_PAYLOAD_DEPTH, PayloadTooDeepError } from '../idempotency.js';

const plainInput = {
  amount: 25,
  currency: 'USD',
  items: [{ sku: 'a', qty: 2 }, null, true],
  note: 'xé"',
  nested: { z: 1.5, a: -3 },
};

describe('hashPayload', () => {
  it('keeps the fingerprint of a plain JSON payload byte-identical', () => {
    // Pinned from core 0.9.0-beta.22: a key claimed before an upgrade must still replay.
    expect(hashPayload({ input: plainInput, authority: 'abc' })).toBe(
      'ddab694517bad95c22f22b736c0034f2e7864a2fc821865b39be4c05c4c7ad9a',
    );
  });

  it('gives distinct bigint values distinct fingerprints', () => {
    const small = hashPayload({ amount: 1n });
    const large = hashPayload({ amount: 1000000n });
    expect(small).not.toBe(large);
    expect(hashPayload({ amount: 1n })).toBe(small);
  });

  it('never matches a bigint against null, a number or a string', () => {
    const big = hashPayload({ amount: 1n });
    expect(big).not.toBe(hashPayload({ amount: null }));
    expect(big).not.toBe(hashPayload({ amount: 1 }));
    expect(big).not.toBe(hashPayload({ amount: '1' }));
    expect(big).not.toBe(hashPayload({ amount: '1n' }));
  });

  it('still refuses a payload nested past the depth limit', () => {
    let deep: unknown = 1n;
    for (let i = 0; i <= MAX_PAYLOAD_DEPTH; i += 1) deep = [deep];
    expect(() => hashPayload(deep)).toThrow(PayloadTooDeepError);
  });
});
