import { describe, expect, it, vi } from 'vitest';
import { IntlErrorCode } from 'next-intl';
import {
  getMissingMessageFallback,
  onTranslationError,
  useCatalogTranslations,
  type MessageFallbackArgs,
} from '../index.js';

vi.mock('next-intl', async (importOriginal) => {
  const actual = await importOriginal<typeof import('next-intl')>();
  const stableT = Object.assign((key: string) => `t:${key}`, {
    rich: (key: string) => `rich:${key}`,
    markup: (key: string) => `markup:${key}`,
    raw: (key: string) => `raw:${key}`,
    has: () => true,
  });
  return {
    ...actual,
    useTranslations: vi.fn(() => stableT),
  };
});

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  let lastDeps: readonly unknown[] | undefined;
  let lastValue: unknown;
  return {
    ...actual,
    useMemo: <T>(factory: () => T, deps: readonly unknown[]): T => {
      const same =
        lastDeps !== undefined &&
        lastDeps.length === deps.length &&
        deps.every((d, i) => Object.is(d, lastDeps?.[i]));
      if (same) return lastValue as T;
      lastDeps = deps;
      lastValue = factory();
      return lastValue as T;
    },
  };
});

describe('getMissingMessageFallback', () => {
  it('returns a visible sentinel with namespace and key', () => {
    const args = {
      namespace: 'common',
      key: 'nav.home',
      error: { code: IntlErrorCode.MISSING_MESSAGE } as MessageFallbackArgs['error'],
    };
    expect(getMissingMessageFallback(args)).toBe('[missing: common.nav.home]');
  });

  it('omits empty namespace', () => {
    const args = {
      key: 'orphan',
      error: { code: IntlErrorCode.MISSING_MESSAGE } as MessageFallbackArgs['error'],
    };
    expect(getMissingMessageFallback(args)).toBe('[missing: orphan]');
  });
});

describe('onTranslationError', () => {
  it('logs without throwing', () => {
    expect(() =>
      onTranslationError({
        code: IntlErrorCode.MISSING_MESSAGE,
        message: 'missing',
      } as Parameters<typeof onTranslationError>[0]),
    ).not.toThrow();
  });
});

describe('useCatalogTranslations', () => {
  it('returns a referentially stable bridge across re-renders when next-intl translator is unchanged', () => {
    const first = useCatalogTranslations('common');
    const second = useCatalogTranslations('common');
    expect(second).toBe(first);
    expect(first('nav.home')).toBe('t:nav.home');
    expect(first.has('nav.home')).toBe(true);
  });
});
