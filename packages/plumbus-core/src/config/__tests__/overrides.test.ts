import { describe, expect, it } from 'vitest';
import { DataValidationError } from '../../errors/index.js';
import { mergeConfig } from '../overrides.js';

describe('mergeConfig', () => {
  it('deeply merges nested plain objects without mutating inputs', () => {
    const base = {
      environment: 'production',
      database: { host: 'db.local', port: 5432, ssl: true },
      queue: { host: 'redis.local', port: 6379 },
    };
    const override = {
      database: { port: 5433 },
      queue: { host: 'redis.prod' },
    };

    const merged = mergeConfig(base, override);
    expect(merged).toEqual({
      environment: 'production',
      database: { host: 'db.local', port: 5433, ssl: true },
      queue: { host: 'redis.prod', port: 6379 },
    });
    expect(base.database.port).toBe(5432);
    expect(override.database).toEqual({ port: 5433 });
  });

  it('skips undefined override values and allows null overrides', () => {
    const base = { a: 1, nested: { keep: true, drop: 'yes' } as Record<string, unknown> | null };
    const merged = mergeConfig(base, { a: undefined, nested: null });
    expect(merged).toEqual({ a: 1, nested: null });
  });

  it('replaces arrays and built-in non-record objects instead of deep-merging them', () => {
    const d1 = new Date('2025-01-01T00:00:00Z');
    const d2 = new Date('2026-01-01T00:00:00Z');
    const m1 = new Map([['a', 1]]);
    const m2 = new Map([['b', 2]]);
    const s1 = new Set(['x']);
    const s2 = new Set(['y']);

    const merged = mergeConfig(
      { tags: ['a', 'b'], at: d1, map: m1, set: s1, box: { inner: 1 } as unknown },
      { tags: ['c'], at: d2, map: m2, set: s2, box: ['array-replaces-obj'] },
    );

    expect(merged.tags).toEqual(['c']);
    expect(merged.at).toBe(d2);
    expect(merged.map).toBe(m2);
    expect(merged.set).toBe(s2);
    expect(merged.box).toEqual(['array-replaces-obj']);
  });

  it('replaces thenables instead of deep-merging them (Zod promise classification parity)', () => {
    const overrideThenable = { then() {}, catch() {}, port: 5433 };
    const baseThenable = { then() {}, catch() {}, host: 'db.local' };

    const overrideReplaces = mergeConfig(
      { database: { host: 'db.local', port: 5432 } as unknown },
      { database: overrideThenable },
    );
    expect(overrideReplaces.database).toBe(overrideThenable);

    const baseReplaced = mergeConfig(
      { database: baseThenable as unknown },
      { database: { port: 5433 } },
    );
    expect(baseReplaced.database).toEqual({ port: 5433 });
  });

  it('merges null-prototype objects cleanly', () => {
    const base = { nested: Object.assign(Object.create(null), { a: 1, b: 2 }) };
    const override = { nested: Object.assign(Object.create(null), { b: 3, c: 4 }) };
    expect(mergeConfig(base, override)).toEqual({ nested: { a: 1, b: 3, c: 4 } });
  });

  it('rejects __proto__, constructor, and prototype keys at top-level and nested levels', () => {
    const protoPayload = JSON.parse('{"__proto__":{"polluted":true}}') as object;
    const nestedProtoPayload = JSON.parse('{"db":{"__proto__":{"polluted":true}}}') as object;

    expect(() => mergeConfig({ a: 1 }, protoPayload)).toThrow(DataValidationError);
    expect(() => mergeConfig({ db: { host: 'localhost' } }, nestedProtoPayload)).toThrow(
      DataValidationError,
    );
    expect(() => mergeConfig({ a: 1 }, { constructor: { prototype: {} } })).toThrow(
      DataValidationError,
    );
    expect(() => mergeConfig({ a: 1 }, { prototype: {} })).toThrow(DataValidationError);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});
