import { describe, expect, it } from 'vitest';
import { PlumbusError } from '../../errors/index.js';
import { digestApprovalInput } from '../digest.js';

const plainInput = {
  amount: 25,
  currency: 'USD',
  items: [{ sku: 'a', qty: 2 }, null, true],
  note: 'xé"',
  nested: { z: 1.5, a: -3 },
};

describe('digestApprovalInput', () => {
  it('keeps the digest of a plain JSON input byte-identical', () => {
    // Pinned from core 0.9.0-beta.22: pending approvals must keep matching after an upgrade.
    expect(digestApprovalInput(plainInput)).toBe(
      '83fc461ecfbec664579d6342e8debaf7ecdeee01d197d7852097698c5c078eeb',
    );
  });

  it('gives distinct bigint values distinct digests', () => {
    expect(digestApprovalInput({ amount: 1n })).not.toBe(digestApprovalInput({ amount: 1000000n }));
    expect(digestApprovalInput({ amount: 1n })).toBe(digestApprovalInput({ amount: 1n }));
    expect(digestApprovalInput({ amount: 1n })).not.toBe(digestApprovalInput({ amount: null }));
    expect(digestApprovalInput({ amount: 1n })).not.toBe(digestApprovalInput({ amount: 1 }));
  });

  it('gives distinct dates distinct digests, apart from an empty object and a string', () => {
    const early = digestApprovalInput({ at: new Date('2026-01-01T00:00:00.000Z') });
    const late = digestApprovalInput({ at: new Date('2026-06-01T00:00:00.000Z') });
    expect(early).not.toBe(late);
    expect(early).not.toBe(digestApprovalInput({ at: {} }));
    expect(early).not.toBe(digestApprovalInput({ at: '2026-01-01T00:00:00.000Z' }));
    expect(early).toBe(digestApprovalInput({ at: new Date('2026-01-01T00:00:00.000Z') }));
  });

  it('gives Map, Set, URL and RegExp values distinct type-preserving digests', () => {
    const pairs: [unknown, unknown][] = [
      [new Map([['a', 1]]), new Map([['a', 2]])],
      [new Set([1]), new Set([2])],
      [new URL('https://example.test/a'), new URL('https://example.test/b')],
      [/a/g, /b/g],
    ];
    for (const [one, other] of pairs) {
      expect(digestApprovalInput({ value: one })).not.toBe(digestApprovalInput({ value: other }));
      expect(digestApprovalInput({ value: one })).not.toBe(digestApprovalInput({ value: {} }));
    }
    expect(digestApprovalInput({ value: new Map([['a', 1]]) })).not.toBe(
      digestApprovalInput({ value: new Set([['a', 1]]) }),
    );
    expect(digestApprovalInput({ value: new Map([['a', 1]]) })).toBe(
      digestApprovalInput({ value: new Map([['a', 1]]) }),
    );
  });

  it('refuses a value with no readable state instead of collapsing it to {}', () => {
    class Opaque {}
    for (const value of [new Opaque(), new ArrayBuffer(4)]) {
      let thrown: unknown;
      try {
        digestApprovalInput({ value });
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(PlumbusError);
      expect((thrown as PlumbusError).code).toBe('validation');
      expect((thrown as PlumbusError).metadata?.reason).toBe('unsupported-approval-input');
    }
  });

  it('still digests empty plain objects and class instances with own properties', () => {
    expect(digestApprovalInput({})).toBe(digestApprovalInput(Object.create(null)));
    class Money {
      constructor(readonly cents: number) {}
    }
    expect(digestApprovalInput(new Money(5))).toBe(digestApprovalInput({ cents: 5 }));
  });
});
