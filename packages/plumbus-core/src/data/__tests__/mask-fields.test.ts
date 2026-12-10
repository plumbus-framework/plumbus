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
  });
});
