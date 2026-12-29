import { describe, expect, it } from 'vitest';
import { LOG_MASK_TOKEN, AUDIT_MASK_TOKEN, maskSensitiveValues } from '../mask-fields.js';

describe('maskSensitiveValues', () => {
  it('masks top-level keys', () => {
    const result = maskSensitiveValues({ email: 'a@b.com', name: 'Ada' }, ['email']);
    expect(result).toEqual({ email: LOG_MASK_TOKEN, name: 'Ada' });
  });

  it('masks nested object keys', () => {
    const result = maskSensitiveValues({ user: { ssn: '123-45-6789', name: 'Ada' } }, ['ssn']);
    expect(result).toEqual({ user: { ssn: LOG_MASK_TOKEN, name: 'Ada' } });
  });

  it('uses AUDIT_MASK_TOKEN when specified', () => {
    const result = maskSensitiveValues({ email: 'a@b.com' }, ['email'], AUDIT_MASK_TOKEN);
    expect(result).toEqual({ email: '***' });
  });

  it('handles circular references without overflowing the call stack and preserves shared DAG refs', () => {
    const shared = { email: 'a@b.com', ok: 1 };
    const cyclic: Record<string, unknown> = { a: shared, b: shared, secret: 'x' };
    cyclic.self = cyclic;

    const result = maskSensitiveValues(cyclic, new Set(['email', 'secret'])) as Record<
      string,
      unknown
    >;
    expect(result.secret).toBe(LOG_MASK_TOKEN);
    expect(result.self).toBe('[Circular]');
    expect(result.a).toEqual({ email: LOG_MASK_TOKEN, ok: 1 });
    expect(result.b).toEqual({ email: LOG_MASK_TOKEN, ok: 1 });
    // Original circular object is never mutated
    expect(cyclic.secret).toBe('x');
    expect(cyclic.self).toBe(cyclic);
    expect(shared.email).toBe('a@b.com');
  });

  it('returns clean objects and arrays by reference (copy-on-write) including NaN, null, Date, and RegExp', () => {
    const createdAt = new Date('2026-01-01T00:00:00.000Z');
    const pattern = /^orders\./;
    const clean = {
      id: 'ord-1',
      count: 3,
      ratio: Number.NaN,
      empty: null,
      createdAt,
      pattern,
      tags: ['a', 'b'],
      nested: { status: 'ok', items: [{ sku: 'X1', qty: 2 }] },
    };

    const result = maskSensitiveValues(clean, ['email', 'ssn', 'password']);
    expect(result).toBe(clean);
    expect((result as typeof clean).createdAt).toBe(createdAt);
    expect((result as typeof clean).pattern).toBe(pattern);
    expect((result as typeof clean).nested).toBe(clean.nested);
  });

  it('masks deeply nested sensitive fields and arrays without mutating input while sharing clean siblings', () => {
    const cleanSibling = { region: 'us-east-1', retries: 0 };
    const cleanItem = { sku: 'A-1', qty: 1 };
    const createdAt = new Date('2026-06-01T00:00:00.000Z');
    const input = {
      meta: cleanSibling,
      createdAt,
      users: [
        { name: 'Ada', contacts: [{ email: 'ada@example.com', primary: true }] },
        { name: 'Grace', item: cleanItem },
      ],
    };

    const result = maskSensitiveValues(input, ['email']) as typeof input;

    expect(result).not.toBe(input);
    expect(result.users).not.toBe(input.users);
    // Clean sibling subtrees are reused by reference
    expect(result.meta).toBe(cleanSibling);
    expect(result.createdAt).toBe(createdAt);
    expect(result.users[1]).toBe(input.users[1]);
    // Deeply nested sensitive field is masked
    expect(result.users[0]?.contacts?.[0]?.email).toBe(LOG_MASK_TOKEN);
    expect(result.users[0]?.contacts?.[0]?.primary).toBe(true);
    // Original input is completely untouched
    expect(input.users[0]?.contacts?.[0]?.email).toBe('ada@example.com');
  });

  it('handles circular references even when no sensitive keys match, and handles null-prototype objects', () => {
    const cyclicClean: Record<string, unknown> = { ok: true };
    cyclicClean.self = cyclicClean;
    const maskedClean = maskSensitiveValues(cyclicClean, ['secret']) as Record<string, unknown>;
    expect(maskedClean).not.toBe(cyclicClean);
    expect(maskedClean.self).toBe('[Circular]');
    expect(cyclicClean.self).toBe(cyclicClean);

    const cyclicArr: unknown[] = [1];
    cyclicArr.push(cyclicArr);
    const maskedArr = maskSensitiveValues(cyclicArr, ['secret']) as unknown[];
    expect(maskedArr).toEqual([1, '[Circular]']);
    expect(cyclicArr[1]).toBe(cyclicArr);

    const nullProto = Object.assign(Object.create(null), { token: 'abc', ok: 1 });
    const maskedNullProto = maskSensitiveValues(nullProto, ['token']) as Record<string, unknown>;
    expect(maskedNullProto).toEqual({ token: LOG_MASK_TOKEN, ok: 1 });
    expect(nullProto.token).toBe('abc');
  });
});
