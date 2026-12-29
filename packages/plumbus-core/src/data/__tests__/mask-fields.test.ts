import { describe, expect, it } from 'vitest';
import { AUDIT_MASK_TOKEN, LOG_MASK_TOKEN, maskSensitiveValues } from '../mask-fields.js';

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

  it('returns fresh plain-object and array snapshots (isolating buffered loggers from post-log mutation) while keeping Date and RegExp', () => {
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

    const result = maskSensitiveValues(clean, ['email', 'ssn', 'password']) as typeof clean;
    expect(result).not.toBe(clean);
    expect(result).toEqual(clean);
    expect(result.createdAt).toEqual(createdAt);
    expect(result.createdAt).not.toBe(createdAt);
    expect(result.pattern).toEqual(pattern);
    expect(result.pattern).not.toBe(pattern);
    expect(result.nested).not.toBe(clean.nested);
    expect(result.tags).not.toBe(clean.tags);

    // Mutating caller input after masking must not mutate the buffered log snapshot
    clean.nested.status = 'mutated';
    clean.tags.push('c');
    expect(result.nested.status).toBe('ok');
    expect(result.tags).toEqual(['a', 'b']);
  });

  it('masks deeply nested sensitive fields and arrays without mutating input or aliasing siblings', () => {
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
    // Clean sibling subtrees are fresh snapshots isolated from post-log mutations
    expect(result.meta).not.toBe(cleanSibling);
    expect(result.meta).toEqual(cleanSibling);
    expect(result.createdAt).toEqual(createdAt);
    expect(result.createdAt).not.toBe(createdAt);
    expect(result.users[1]).not.toBe(input.users[1]);
    expect(result.users[1]).toEqual(input.users[1]);
    // Deeply nested sensitive field is masked
    expect(result.users[0]?.contacts?.[0]?.email).toBe(LOG_MASK_TOKEN);
    expect(result.users[0]?.contacts?.[0]?.primary).toBe(true);
    // Original input is completely untouched
    expect(input.users[0]?.contacts?.[0]?.email).toBe('ada@example.com');
  });

  it('prevents prototype toJSON() leaks, evaluates getters once, and preserves own __proto__ safely', () => {
    // Prototype toJSON() on a class instance must not bypass masking during later JSON.stringify
    class SecretBox {
      publicField = 'ok';
      secret = 'top-secret';
      toJSON() {
        return { leaked: this.secret };
      }
    }
    const withToJson = new SecretBox();
    const maskedToJson = maskSensitiveValues(withToJson, ['secret']) as Record<string, unknown>;
    expect(JSON.parse(JSON.stringify(maskedToJson))).toEqual({
      publicField: 'ok',
      secret: LOG_MASK_TOKEN,
    });

    // Getters are evaluated once during masking (not re-evaluated by JSON.stringify)
    let reads = 0;
    const withGetter = {
      get count() {
        reads += 1;
        return reads;
      },
    };
    const maskedGetter = maskSensitiveValues(withGetter, ['secret']) as Record<string, unknown>;
    expect(reads).toBe(1);
    expect(maskedGetter.count).toBe(1);
    expect(JSON.parse(JSON.stringify(maskedGetter))).toEqual({ count: 1 });
    expect(reads).toBe(1);

    // Own enumerable __proto__ property is preserved as data without mutating Object.prototype
    const withProto = JSON.parse('{"__proto__":{"admin":true},"secret":"pw"}') as Record<
      string,
      unknown
    >;
    const maskedProto = maskSensitiveValues(withProto, ['secret']) as Record<string, unknown>;
    expect(Object.hasOwn(maskedProto, '__proto__')).toBe(true);
    expect(Object.getOwnPropertyDescriptor(maskedProto, '__proto__')?.value).toEqual({
      admin: true,
    });
    expect(maskedProto.secret).toBe(LOG_MASK_TOKEN);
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

  it('clones plain Date/RegExp, masks Date/RegExp with own properties, and omits own enumerable toJSON()', () => {
    const plainDate = new Date('2026-01-01T00:00:00.000Z');
    const plainRe = /abc/gi;
    const maskedPlain = maskSensitiveValues({ d: plainDate, r: plainRe }, ['secret']) as Record<
      string,
      unknown
    >;
    expect(maskedPlain.d).toBeInstanceOf(Date);
    expect(maskedPlain.d).not.toBe(plainDate);
    expect((maskedPlain.d as Date).toISOString()).toBe('2026-01-01T00:00:00.000Z');
    plainDate.setTime(0);
    expect((maskedPlain.d as Date).toISOString()).toBe('2026-01-01T00:00:00.000Z');

    expect(maskedPlain.r).toBeInstanceOf(RegExp);
    expect(maskedPlain.r).not.toBe(plainRe);
    (plainRe as unknown as Record<string, unknown>).secret = 'post-log-secret';
    expect(JSON.parse(JSON.stringify(maskedPlain.r))).toEqual({});

    const annotatedRe = Object.assign(/xyz/, { secret: 'leaked', ok: 1 });
    const maskedAnnotatedRe = maskSensitiveValues({ r: annotatedRe }, ['secret']) as Record<
      string,
      unknown
    >;
    expect(JSON.parse(JSON.stringify(maskedAnnotatedRe))).toEqual({
      r: { secret: LOG_MASK_TOKEN, ok: 1 },
    });

    const ownToJson = {
      secret: 'top-secret',
      publicField: 'safe',
      toJSON() {
        return { leaked: 'top-secret' };
      },
    };
    const maskedOwnToJson = maskSensitiveValues(ownToJson, ['secret']) as Record<string, unknown>;
    expect(JSON.parse(JSON.stringify(maskedOwnToJson))).toEqual({
      secret: LOG_MASK_TOKEN,
      publicField: 'safe',
    });
  });
});
