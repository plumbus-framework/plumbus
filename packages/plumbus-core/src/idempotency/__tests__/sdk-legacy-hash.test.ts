import { describe, expect, it } from 'vitest';
import { hashIdempotencyPayload, legacyIdempotencyPayloadHash } from '../../sdk.js';

describe('legacyIdempotencyPayloadHash (SDK export)', () => {
  it('is exported so apps that stored their own version 1 hashes can still compare them', () => {
    const legacy = legacyIdempotencyPayloadHash({ a: 1, b: 'x' });
    expect(legacy).toMatch(/^[0-9a-f]{64}$/);
    // Version 1 merged `undefined`-valued keys with absent ones; version 2 does not.
    expect(legacyIdempotencyPayloadHash({ a: 1, b: 'x', c: undefined })).toBe(legacy);
    expect(hashIdempotencyPayload({ a: 1, b: 'x' })).not.toBe(legacy);
  });
});
