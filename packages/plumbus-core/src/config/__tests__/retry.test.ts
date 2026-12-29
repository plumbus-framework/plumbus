import { describe, expect, it } from 'vitest';
import { DataValidationError, PlumbusError } from '../../errors/index.js';
import { isDeferredDelivery, isPermanentFailure } from '../retry.js';

describe('isPermanentFailure', () => {
  it.each([
    'validation',
    'forbidden',
    'unauthorized',
    'dependencyViolation',
  ])('treats %s code as permanent by default', (code) => {
    expect(isPermanentFailure({ code })).toBe(true);
  });

  it('recognizes PlumbusError subclasses and respects metadata.retryable', () => {
    expect(isPermanentFailure(new DataValidationError('bad input'))).toBe(true);
    expect(
      isPermanentFailure(new PlumbusError('validation', 'retryable', { retryable: true })),
    ).toBe(false);
    expect(isPermanentFailure(new PlumbusError('internal', 'fatal', { retryable: false }))).toBe(
      true,
    );
    expect(isPermanentFailure(new PlumbusError('internal', 'transient'))).toBe(false);
    expect(isPermanentFailure(new Error('generic failure'))).toBe(false);
  });

  it('respects explicit boolean metadata.retryable over code', () => {
    expect(isPermanentFailure({ code: 'validation', metadata: { retryable: true } })).toBe(false);
    expect(isPermanentFailure({ code: 'timeout', metadata: { retryable: false } })).toBe(true);
    expect(isPermanentFailure({ metadata: { retryable: false } })).toBe(true);
    expect(isPermanentFailure({ metadata: { retryable: true } })).toBe(false);
    expect(isPermanentFailure({ code: 'forbidden', metadata: { extra: 1 } })).toBe(true);
  });

  it('returns false for non-object, null, primitive, array, thenable, and built-in non-record inputs', () => {
    const arrayWithCode = Object.assign([], { code: 'validation' });
    const dateWithCode = Object.assign(new Date(), { code: 'validation' });
    const mapWithCode = Object.assign(new Map(), { code: 'validation' });
    const setWithCode = Object.assign(new Set(), { code: 'validation' });
    const promiseWithCode = Object.assign(Promise.resolve(), { code: 'validation' });
    const thenableWithCode = { then() {}, catch() {}, code: 'validation' };
    const thenableWithMetadata = {
      then() {},
      catch() {},
      metadata: { retryable: false },
    };
    const metaThenable = {
      code: 'validation',
      metadata: { then() {}, catch() {}, retryable: false },
    };
    const fnWithCode = Object.assign(() => {}, { code: 'validation' });

    for (const bad of [
      null,
      undefined,
      'validation',
      42,
      true,
      Symbol('err'),
      arrayWithCode,
      dateWithCode,
      mapWithCode,
      setWithCode,
      promiseWithCode,
      thenableWithCode,
      thenableWithMetadata,
      metaThenable,
      fnWithCode,
    ]) {
      expect(isPermanentFailure(bad)).toBe(false);
    }
  });

  it('returns false when code or metadata fields have invalid types', () => {
    expect(isPermanentFailure({ code: 123, metadata: { retryable: false } })).toBe(false);
    expect(isPermanentFailure({ code: 'validation', metadata: null })).toBe(false);
    expect(isPermanentFailure({ code: 'validation', metadata: [] })).toBe(false);
    expect(isPermanentFailure({ code: 'validation', metadata: 'bad' })).toBe(false);
    expect(isPermanentFailure({ code: 'validation', metadata: new Date() })).toBe(false);
    expect(isPermanentFailure({ code: 'validation', metadata: { retryable: 'no' } })).toBe(false);
    expect(isPermanentFailure({ code: 'validation', metadata: { retryable: 0 } })).toBe(false);
  });

  it('handles prototype/accessor getters and safely catches throwing getters', () => {
    const getterErr = {
      get code() {
        return 'validation';
      },
    };
    const getterMetaErr = {
      get metadata() {
        return { retryable: false };
      },
    };
    expect(isPermanentFailure(getterErr)).toBe(true);
    expect(isPermanentFailure(getterMetaErr)).toBe(true);

    const throwingCode = {
      get code() {
        throw new Error('boom');
      },
    };
    const throwingMetadata = {
      get metadata() {
        throw new Error('boom');
      },
    };
    const throwingRetryable = {
      metadata: {
        get retryable() {
          throw new Error('boom');
        },
      },
    };
    expect(isPermanentFailure(throwingCode)).toBe(false);
    expect(isPermanentFailure(throwingMetadata)).toBe(false);
    expect(isPermanentFailure(throwingRetryable)).toBe(false);
  });
});

describe('isDeferredDelivery', () => {
  it('returns true only when metadata.deliveryDeferred is strictly true', () => {
    expect(isDeferredDelivery({ metadata: { deliveryDeferred: true } })).toBe(true);
    expect(
      isDeferredDelivery(
        Object.assign(new Error('claimed'), {
          metadata: { deliveryDeferred: true, owner: 'worker-2' },
        }),
      ),
    ).toBe(true);
    expect(isDeferredDelivery({ metadata: { deliveryDeferred: false } })).toBe(false);
    expect(isDeferredDelivery({ metadata: { deliveryDeferred: 'true' } })).toBe(false);
    expect(isDeferredDelivery({ metadata: { deliveryDeferred: 1 } })).toBe(false);
    expect(isDeferredDelivery({ metadata: {} })).toBe(false);
  });

  it('returns false for non-object, array, thenable, built-in, and throwing-getter errors', () => {
    const arrayDeferred = Object.assign([], { metadata: { deliveryDeferred: true } });
    const metaArray = { metadata: Object.assign([], { deliveryDeferred: true }) };
    const dateDeferred = Object.assign(new Date(), { metadata: { deliveryDeferred: true } });
    const thenableDeferred = {
      then() {},
      catch() {},
      metadata: { deliveryDeferred: true },
    };
    const metaThenableDeferred = {
      metadata: { then() {}, catch() {}, deliveryDeferred: true },
    };
    const throwingMeta = {
      get metadata() {
        throw new Error('boom');
      },
    };
    const throwingFlag = {
      metadata: {
        get deliveryDeferred() {
          throw new Error('boom');
        },
      },
    };

    for (const bad of [
      null,
      undefined,
      'deferred',
      1,
      arrayDeferred,
      metaArray,
      dateDeferred,
      thenableDeferred,
      metaThenableDeferred,
      { metadata: null },
      { metadata: new Map() },
      throwingMeta,
      throwingFlag,
    ]) {
      expect(isDeferredDelivery(bad)).toBe(false);
    }
  });
});
