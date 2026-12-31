import { describe, expect, it } from 'vitest';
import { mapCoreError } from '../envelope.js';

describe('mapCoreError', () => {
  it.each([
    ['validation', 'validation_failed', 400],
    ['notFound', 'not_found', 404],
    ['forbidden', 'forbidden', 403],
    ['conflict', 'conflict', 409],
  ] as const)('maps %s to %s', (code, expected, status) => {
    const mapped = mapCoreError({ code, message: 'bad' }, 'req_1', 'v1');
    expect(mapped.status).toBe(status);
    expect(mapped.body.error.code).toBe(expected);
  });

  it('uses generic message for internal errors', () => {
    const { body } = mapCoreError(
      { code: 'internal', message: 'database connection leaked secret' },
      'req_1',
      'v1',
    );
    expect(body.error.message).toBe('An internal error occurred');
    expect(body.error.code).toBe('internal_error');
  });

  it('maps leaseLost to conflict', () => {
    const { status, body } = mapCoreError(
      { code: 'leaseLost', message: 'lease expired' },
      'req_1',
      'v1',
    );
    expect(status).toBe(409);
    expect(body.error.code).toBe('conflict');
  });

  it('populates validation details from issues metadata', () => {
    const { body } = mapCoreError(
      {
        code: 'validation',
        message: 'Invalid input',
        metadata: {
          issues: [{ path: ['email'], message: 'Invalid email' }],
        },
      },
      'req_1',
      'v1',
    );
    expect(body.error.details).toEqual([{ path: 'email', message: 'Invalid email' }]);
  });

  it('honors metadata.httpStatus override', () => {
    const { status } = mapCoreError(
      { code: 'forbidden', message: 'nope', metadata: { httpStatus: 418 } },
      'req_1',
      'v1',
    );
    expect(status).toBe(418);
  });
});

describe('mapCoreError — idempotency', () => {
  it('maps idempotency_conflict to 409 and unauthorized to 401', () => {
    const conflict = mapCoreError(
      { code: 'idempotency_conflict', message: 'Idempotency key reused with different input' },
      'r1',
      'v1',
    );
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe('idempotency_conflict');
    const unauthorized = mapCoreError({ code: 'unauthorized', message: 'no' }, 'r1', 'v1');
    expect(unauthorized.status).toBe(401);
    expect(unauthorized.body.error.code).toBe('unauthenticated');
  });
});
