import { describe, expect, it, vi } from 'vitest';
import type { TranslationDefinition } from '@plumbus/core';
import { createExecutionContext } from '@plumbus/core/runtime';
import { createTestAuth, createTestContext, createTestData } from '@plumbus/core/testing';
import { KnowledgeError, KnowledgeErrorCode } from '../../internal/knowledge-error.js';
import { translationCatalog } from '../translation-catalog.js';

const helpTranslations: TranslationDefinition = {
  name: 'common',
  defaultLocale: 'en',
  locales: ['en', 'he'],
  messages: {
    en: { greeting: 'Hello', farewell: 'Bye' },
    he: { greeting: 'שלום', farewell: 'להתראות' },
  },
};

describe('translationCatalog', () => {
  it('returns Hebrew strings for he locale via getCatalog override', async () => {
    const ctx = createTestContext();
    const provider = translationCatalog({
      namespaces: ['common'],
      getCatalog: (locale) =>
        locale === 'he' ? { common: { greeting: 'שלום' } } : { common: { greeting: 'Hello' } },
    });
    const block = await provider.getBlock(ctx, { locale: 'he' });
    expect(block).toContain('שלום');
  });

  it('reads live values from ctx.translations when locale matches', async () => {
    const ctx = createExecutionContext({
      auth: createTestAuth(),
      data: createTestData(),
      translations: {
        locale: 'en',
        t: (key) => (key === 'common.greeting' ? 'Live Hello' : key),
      },
    });
    const provider = translationCatalog({
      namespaces: ['common'],
      definitions: [helpTranslations],
    });
    const block = await provider.getBlock(ctx, { locale: 'en' });
    expect(block).toContain('Live Hello');
    expect(block).not.toContain('greeting: Hello');
  });

  it('falls back to definitions resolver when locale differs from ctx', async () => {
    const ctx = createExecutionContext({
      auth: createTestAuth(),
      data: createTestData(),
      translations: { locale: 'en', t: (key) => key },
    });
    const provider = translationCatalog({
      namespaces: ['common'],
      definitions: [helpTranslations],
    });
    const block = await provider.getBlock(ctx, { locale: 'he' });
    expect(block).toContain('שלום');
  });

  it('applies keyFilter', async () => {
    const ctx = createTestContext();
    const provider = translationCatalog({
      namespaces: ['common'],
      getCatalog: () => ({ common: { keep: 'yes', drop: 'no' } }),
      keyFilter: (key) => key === 'keep',
    });
    const block = await provider.getBlock(ctx, { locale: 'en' });
    expect(block).toContain('keep');
    expect(block).not.toContain('drop');
  });

  it('stops resolving live translations once maxTokens budget is reached', async () => {
    const messages: Record<string, string> = {};
    for (let i = 0; i < 200; i++) {
      messages[`k_${i}`] = `Message number ${i} with enough text to consume tokens`;
    }
    const largeDef: TranslationDefinition = {
      name: 'large',
      defaultLocale: 'en',
      locales: ['en'],
      messages: { en: messages },
    };

    const tSpy = vi.fn((key: string) => `live:${key}`);
    const ctx = createExecutionContext({
      auth: createTestAuth(),
      data: createTestData(),
      translations: { locale: 'en', t: tSpy },
    });

    const provider = translationCatalog({
      namespaces: ['large'],
      definitions: [largeDef],
    });
    const block = await provider.getBlock(ctx, { locale: 'en' }, { maxTokens: 50 });
    expect(block).toContain('k_0: live:large.k_0');
    expect(tSpy.mock.calls.length).toBeLessThan(20);
  });

  it('evaluates dynamic closure-based keyFilter per request across calls', async () => {
    const allowed = new Set<string>(['greeting']);
    const ctx = createExecutionContext({
      auth: createTestAuth(),
      data: createTestData(),
      translations: { locale: 'en', t: (k) => `live:${k}` },
    });

    const provider = translationCatalog({
      namespaces: ['common'],
      definitions: [helpTranslations],
      keyFilter: (key) => allowed.has(key),
    });

    expect(await provider.getBlock(ctx, { locale: 'en' })).toBe('greeting: live:common.greeting');
    expect(await provider.getBlock(ctx, { locale: 'he' })).toBe('greeting: שלום');

    // Mutate allowlist between calls: new selection takes effect immediately (bounded & unbounded).
    allowed.clear();
    allowed.add('farewell');
    expect(await provider.getBlock(ctx, { locale: 'en' })).toBe('farewell: live:common.farewell');
    expect(await provider.getBlock(ctx, { locale: 'he' }, { maxTokens: 50 })).toBe(
      'farewell: להתראות',
    );

    // Empty allowlist yields empty output without extra separators.
    allowed.clear();
    expect(await provider.getBlock(ctx, { locale: 'en' })).toBe('');

    // On keysByNamespace-only locale mismatch, dynamic keyFilter controls error precedence per call.
    const keysOnlyAllowed = new Set<string>();
    const keysOnlyProvider = translationCatalog({
      namespaces: ['common'],
      keysByNamespace: { common: ['greeting'] },
      keyFilter: (key) => keysOnlyAllowed.has(key),
    });
    expect(await keysOnlyProvider.getBlock(ctx, { locale: 'he' })).toBe('');
    keysOnlyAllowed.add('greeting');
    await expect(keysOnlyProvider.getBlock(ctx, { locale: 'he' })).rejects.toMatchObject({
      code: KnowledgeErrorCode.translationUnavailable,
    });
  });

  it('preserves this-binding on method-based opts.keyFilter across default and custom catalog paths', async () => {
    const ctx = createExecutionContext({
      auth: createTestAuth(),
      data: createTestData(),
      translations: { locale: 'en', t: (k) => `live:${k}` },
    });

    const defOpts = {
      namespaces: ['common'],
      definitions: [helpTranslations],
      prefix: 'gr',
      keyFilter(this: { prefix: string }, key: string) {
        return key.startsWith(this.prefix);
      },
    };
    const defProvider = translationCatalog(defOpts);
    expect(await defProvider.getBlock(ctx, { locale: 'en' })).toBe(
      'greeting: live:common.greeting',
    );
    expect(await defProvider.getBlock(ctx, { locale: 'he' })).toBe('greeting: שלום');
    expect(await defProvider.getBlock(ctx, { locale: 'he' }, { maxTokens: 50 })).toBe(
      'greeting: שלום',
    );

    // Mutating property accessed via `this` takes effect immediately.
    defOpts.prefix = 'fa';
    expect(await defProvider.getBlock(ctx, { locale: 'en' })).toBe(
      'farewell: live:common.farewell',
    );
    expect(await defProvider.getBlock(ctx, { locale: 'en' }, { maxTokens: 50 })).toBe(
      'farewell: live:common.farewell',
    );

    const customOpts = {
      namespaces: ['common'],
      prefix: 'ok_',
      getCatalog: () => ({ common: { ok_one: 'yes', skip_two: 'no' } }),
      keyFilter(this: { prefix: string }, key: string) {
        return key.startsWith(this.prefix);
      },
    };
    const customProvider = translationCatalog(customOpts);
    expect(await customProvider.getBlock(ctx, { locale: 'en' })).toBe('ok_one: yes');

    const keysOnlyOpts = {
      namespaces: ['common'],
      keysByNamespace: { common: ['greeting'] },
      allow: false,
      keyFilter(this: { allow: boolean }) {
        return this.allow;
      },
    };
    const keysOnlyProvider = translationCatalog(keysOnlyOpts);
    expect(await keysOnlyProvider.getBlock(ctx, { locale: 'he' })).toBe('');
    keysOnlyOpts.allow = true;
    await expect(keysOnlyProvider.getBlock(ctx, { locale: 'he' })).rejects.toMatchObject({
      code: KnowledgeErrorCode.translationUnavailable,
    });
  });

  it('reads replaced opts.keyFilter dynamically after construction (from undefined or allow-all)', async () => {
    const ctx = createExecutionContext({
      auth: createTestAuth(),
      data: createTestData(),
      translations: { locale: 'en', t: (k) => `live:${k}` },
    });

    // Starts with keyFilter omitted (undefined -> precomputed unfiltered entry list).
    const defOpts: Parameters<typeof translationCatalog>[0] = {
      namespaces: ['common'],
      definitions: [helpTranslations],
    };
    const defProvider = translationCatalog(defOpts);
    expect(await defProvider.getBlock(ctx, { locale: 'en' })).toBe(
      'greeting: live:common.greeting\n\nfarewell: live:common.farewell',
    );

    // Replace undefined with a restrictive filter after construction.
    defOpts.keyFilter = (key) => key === 'farewell';
    expect(await defProvider.getBlock(ctx, { locale: 'en' })).toBe(
      'farewell: live:common.farewell',
    );
    expect(await defProvider.getBlock(ctx, { locale: 'he' }, { maxTokens: 50 })).toBe(
      'farewell: להתראות',
    );

    // Clearing opts.keyFilter back to undefined restores the unfiltered precomputed list.
    defOpts.keyFilter = undefined;
    expect(await defProvider.getBlock(ctx, { locale: 'he' })).toBe(
      'greeting: שלום\n\nfarewell: להתראות',
    );

    // Also verify replacing allow-all keyFilter on custom getCatalog path.
    const customOpts: Parameters<typeof translationCatalog>[0] = {
      namespaces: ['common'],
      getCatalog: () => ({ common: { keep: 'yes', drop: 'no' } }),
      keyFilter: () => true,
    };
    const customProvider = translationCatalog(customOpts);
    expect(await customProvider.getBlock(ctx, { locale: 'en' })).toBe('keep: yes\n\ndrop: no');
    customOpts.keyFilter = (key) => key === 'keep';
    expect(await customProvider.getBlock(ctx, { locale: 'en' })).toBe('keep: yes');
  });

  it('preserves JavaScript object integer-key enumeration order for explicit and definition keys', async () => {
    const ctx = createExecutionContext({
      auth: createTestAuth(),
      data: createTestData(),
      translations: {
        locale: 'en',
        t: (fullKey) => fullKey.split('.').pop() ?? '',
      },
    });

    // Explicit keysByNamespace: ['a', '1'] must enumerate as ['1', 'a'], so maxTokens: 1 picks '1: 1'.
    const explicitBounded = translationCatalog({
      namespaces: ['common'],
      keysByNamespace: { common: ['a', '1'] },
    });
    expect(await explicitBounded.getBlock(ctx, { locale: 'en' }, { maxTokens: 1 })).toBe('1: 1');
    expect(await explicitBounded.getBlock(ctx, { locale: 'en' })).toBe('1: 1\n\na: a');

    // Multiple numeric keys sort ascending before non-numeric insertion order.
    const explicitMulti = translationCatalog({
      namespaces: ['common'],
      keysByNamespace: { common: ['a', '2', '1', 'b', '2'] },
    });
    expect(await explicitMulti.getBlock(ctx, { locale: 'en' })).toBe(
      '1: 1\n\n2: 2\n\na: a\n\nb: b',
    );

    // Definition-derived keys across locales also enumerate integer keys first.
    const numericDef: TranslationDefinition = {
      name: 'nums',
      defaultLocale: 'en',
      locales: ['en', 'he'],
      messages: {
        en: { a: 'A' },
        he: { '1': '1' },
      },
    };
    const defProvider = translationCatalog({
      namespaces: ['nums'],
      definitions: [numericDef],
    });
    expect(await defProvider.getBlock(ctx, { locale: 'he' }, { maxTokens: 1 })).toBe('1: 1');
    expect(await defProvider.getBlock(ctx, { locale: 'he' })).toBe('1: 1\n\na: A');
  });

  it('throws translationUnavailable for empty namespace even when maxTokens is tiny', async () => {
    const ctx = createExecutionContext({
      auth: createTestAuth(),
      data: createTestData(),
      translations: { locale: 'en', t: (k) => `long-value-${k}` },
    });

    const defaultProvider = translationCatalog({
      namespaces: ['common', 'missing'],
      definitions: [helpTranslations],
    });
    await expect(
      defaultProvider.getBlock(ctx, { locale: 'en' }, { maxTokens: 1 }),
    ).rejects.toMatchObject({
      code: KnowledgeErrorCode.translationUnavailable,
    });

    const customProvider = translationCatalog({
      namespaces: ['common', 'missing'],
      getCatalog: () => ({ common: { greeting: 'Very long greeting text' } }),
    });
    await expect(
      customProvider.getBlock(ctx, { locale: 'en' }, { maxTokens: 1 }),
    ).rejects.toMatchObject({
      code: KnowledgeErrorCode.translationUnavailable,
    });
  });

  it('throws translationUnavailable on locale mismatch without definitions even under tiny maxTokens', async () => {
    const ctx = createExecutionContext({
      auth: createTestAuth(),
      data: createTestData(),
      translations: { locale: 'en', t: (k) => k },
    });
    const provider = translationCatalog({
      namespaces: ['common'],
      keysByNamespace: { common: ['greeting'] },
    });

    await expect(provider.getBlock(ctx, { locale: 'he' }, { maxTokens: 1 })).rejects.toThrow(
      KnowledgeError,
    );
  });

  it('preserves this-binding on class-based ctx.translations and falls back to defaultLocale', async () => {
    class BoundTranslations {
      readonly locale = 'en';
      private readonly prefix = 'BOUND';
      t(key: string): string {
        return `${this.prefix}:${key}`;
      }
    }

    const partialDef: TranslationDefinition = {
      name: 'common',
      defaultLocale: 'en',
      locales: ['en', 'he'],
      messages: {
        en: { greeting: 'Hello', fallbackOnly: 'Fallback EN' },
        he: { greeting: 'שלום' },
      },
    };

    const ctx = createExecutionContext({
      auth: createTestAuth(),
      data: createTestData(),
      translations: new BoundTranslations(),
    });
    const provider = translationCatalog({
      namespaces: ['common'],
      definitions: [partialDef],
    });

    const enBlock = await provider.getBlock(ctx, { locale: 'en' });
    expect(enBlock).toBe(
      'greeting: BOUND:common.greeting\n\nfallbackOnly: BOUND:common.fallbackOnly',
    );

    const heBlock = await provider.getBlock(ctx, { locale: 'he' });
    expect(heBlock).toBe('greeting: שלום\n\nfallbackOnly: Fallback EN');

    const frBlock = await provider.getBlock(ctx, { locale: 'fr' });
    expect(frBlock).toBe('greeting: Hello\n\nfallbackOnly: Fallback EN');
  });

  it('stops immediately on exact budget fit across all bounded packing paths without touching trailing keys', async () => {
    const trailingCount = 10_000;
    const hugeMessages: Record<string, string> = { a: 'x' };
    for (let i = 0; i < trailingCount; i++) {
      hugeMessages[`k_${i}`] = `v_${i}`;
    }

    // 1. Live path (useLive === true): maxTokens: 1 exact fit ("a: x" = 4 chars = 1 token).
    const liveFilterRejectTrailing = vi.fn((key: string) => key === 'a');
    const liveFilterAllowAll = vi.fn(() => true);
    const liveT = vi.fn((fullKey: string) => {
      if (fullKey !== 'big.a') {
        throw new Error(`unexpected translate call for ${fullKey}`);
      }
      return 'x';
    });
    const liveCtx = createExecutionContext({
      auth: createTestAuth(),
      data: createTestData(),
      translations: { locale: 'en', t: liveT },
    });
    const bigDef: TranslationDefinition = {
      name: 'big',
      defaultLocale: 'en',
      locales: ['en', 'he'],
      messages: { en: hugeMessages, he: hugeMessages },
    };
    const liveProviderReject = translationCatalog({
      namespaces: ['big'],
      definitions: [bigDef],
      keyFilter: liveFilterRejectTrailing,
    });
    expect(await liveProviderReject.getBlock(liveCtx, { locale: 'en' }, { maxTokens: 1 })).toBe(
      'a: x',
    );
    expect(liveFilterRejectTrailing).toHaveBeenCalledTimes(1);
    expect(liveT).toHaveBeenCalledTimes(1);

    // Same exact fit with allow-all filter: key #2 would throw in liveT if reached.
    liveT.mockClear();
    const liveProviderAllowAll = translationCatalog({
      namespaces: ['big'],
      definitions: [bigDef],
      keyFilter: liveFilterAllowAll,
    });
    expect(await liveProviderAllowAll.getBlock(liveCtx, { locale: 'en' }, { maxTokens: 1 })).toBe(
      'a: x',
    );
    expect(liveFilterAllowAll).toHaveBeenCalledTimes(1);
    expect(liveT).toHaveBeenCalledTimes(1);

    // Live path with maxTokens: 2 also stops immediately (next entry needs separator + >=1 token = 2).
    liveFilterAllowAll.mockClear();
    liveT.mockClear();
    expect(await liveProviderAllowAll.getBlock(liveCtx, { locale: 'en' }, { maxTokens: 2 })).toBe(
      'a: x',
    );
    expect(liveFilterAllowAll).toHaveBeenCalledTimes(1);
    expect(liveT).toHaveBeenCalledTimes(1);

    // 2. Static fallback path (!useLive && !hasDot): stops immediately after exact fit.
    const staticFilter = vi.fn((key: string) => key === 'a');
    const staticProvider = translationCatalog({
      namespaces: ['big'],
      definitions: [bigDef],
      keyFilter: staticFilter,
    });
    expect(await staticProvider.getBlock(liveCtx, { locale: 'he' }, { maxTokens: 1 })).toBe('a: x');
    expect(staticFilter).toHaveBeenCalledTimes(1);

    // 3. Dotted namespace static resolver path (!useLive && hasDot): stops immediately after exact fit.
    const dottedDef: TranslationDefinition = {
      name: 'app.big',
      defaultLocale: 'en',
      locales: ['en', 'he'],
      messages: { en: hugeMessages, he: hugeMessages },
    };
    const rootAppDef: TranslationDefinition = {
      name: 'app',
      defaultLocale: 'en',
      locales: ['en', 'he'],
      messages: { en: { 'big.a': 'x' }, he: { 'big.a': 'x' } },
    };
    const dottedFilter = vi.fn((key: string) => key === 'a');
    const dottedProvider = translationCatalog({
      namespaces: ['app.big'],
      definitions: [dottedDef, rootAppDef],
      keyFilter: dottedFilter,
    });
    expect(await dottedProvider.getBlock(liveCtx, { locale: 'he' }, { maxTokens: 1 })).toBe('a: x');
    expect(dottedFilter).toHaveBeenCalledTimes(1);

    // 4. Custom getCatalog path: stops immediately after exact fit.
    const customFilter = vi.fn((key: string) => key === 'a');
    const customProvider = translationCatalog({
      namespaces: ['big'],
      getCatalog: () => ({ big: hugeMessages }),
      keyFilter: customFilter,
    });
    expect(await customProvider.getBlock(liveCtx, { locale: 'en' }, { maxTokens: 1 })).toBe('a: x');
    expect(customFilter).toHaveBeenCalledTimes(1);
  });

  it('handles maxTokens edge cases (0, negative, fractional < 1, empty values, multi-entry exact fit)', async () => {
    const tSpy = vi.fn((fullKey: string) => {
      if (fullKey === 'edge.a') return 'x';
      if (fullKey === 'edge.b') return 'y';
      if (fullKey === 'edge.empty') return '';
      throw new Error(`unexpected translate call for ${fullKey}`);
    });
    const ctx = createExecutionContext({
      auth: createTestAuth(),
      data: createTestData(),
      translations: { locale: 'en', t: tSpy },
    });

    // maxTokens: 3 fits two 1-token entries ("a: x" + separator + "b: y" = 3) and stops before "c".
    const multiFilter = vi.fn(() => true);
    const multiProvider = translationCatalog({
      namespaces: ['edge'],
      keysByNamespace: { edge: ['a', 'b', 'c'] },
      keyFilter: multiFilter,
    });
    expect(await multiProvider.getBlock(ctx, { locale: 'en' }, { maxTokens: 3 })).toBe(
      'a: x\n\nb: y',
    );
    expect(multiFilter).toHaveBeenCalledTimes(2);
    expect(tSpy).toHaveBeenCalledTimes(2);

    // Empty string value ("empty: " = 7 chars -> 2 tokens) with maxTokens: 2 stops before "c".
    multiFilter.mockClear();
    tSpy.mockClear();
    const emptyValProvider = translationCatalog({
      namespaces: ['edge'],
      keysByNamespace: { edge: ['empty', 'c'] },
      keyFilter: multiFilter,
    });
    expect(await emptyValProvider.getBlock(ctx, { locale: 'en' }, { maxTokens: 2 })).toBe(
      'empty: ',
    );
    expect(multiFilter).toHaveBeenCalledTimes(1);
    expect(tSpy).toHaveBeenCalledTimes(1);

    // Fractional 0 < maxTokens < 1 cannot fit any `${key}: ${value}` entry (min 1 token).
    multiFilter.mockClear();
    tSpy.mockClear();
    expect(await multiProvider.getBlock(ctx, { locale: 'en' }, { maxTokens: 0.5 })).toBe('');
    expect(multiFilter).not.toHaveBeenCalled();
    expect(tSpy).not.toHaveBeenCalled();

    const customFilter = vi.fn(() => true);
    const customProvider = translationCatalog({
      namespaces: ['edge'],
      getCatalog: () => ({ edge: { a: 'x', b: 'y' } }),
      keyFilter: customFilter,
    });
    expect(await customProvider.getBlock(ctx, { locale: 'en' }, { maxTokens: 0.5 })).toBe('');
    expect(customFilter).not.toHaveBeenCalled();

    // maxTokens: 0 and negative values match packBlocks unbounded behavior.
    const smallProvider = translationCatalog({
      namespaces: ['edge'],
      keysByNamespace: { edge: ['a', 'b'] },
    });
    expect(await smallProvider.getBlock(ctx, { locale: 'en' }, { maxTokens: 0 })).toBe(
      'a: x\n\nb: y',
    );
    expect(await smallProvider.getBlock(ctx, { locale: 'en' }, { maxTokens: -5 })).toBe(
      'a: x\n\nb: y',
    );
    expect(await customProvider.getBlock(ctx, { locale: 'en' }, { maxTokens: 0 })).toBe(
      'a: x\n\nb: y',
    );
  });

  it('accepts very large key lists', async () => {
    const ctx = { translations: { locale: 'en', t: (k: string) => k } } as never;
    const provider = translationCatalog({
      namespaces: ['all'],
      keysByNamespace: { all: Array.from({ length: 150_000 }, (_, i) => `k${i}`) },
    });
    expect(await provider.getBlock(ctx, { locale: 'en' }, { maxTokens: 4 })).toBe('k0: all.k0');
  });

  it('follows key lists, namespaces and definitions that change after construction', async () => {
    const ctx = { translations: { locale: 'en', t: (k: string) => k } } as never;
    const keys = ['welcome', 'oldPolicy'];
    const namespaces = ['help'];
    const keysByNamespace: Record<string, string[]> = { help: keys, faq: ['q'] };
    const provider = translationCatalog({ namespaces, keysByNamespace });
    const block = () => provider.getBlock(ctx, { locale: 'en' });
    expect(await block()).toBe('welcome: help.welcome\n\noldPolicy: help.oldPolicy');
    expect(await block()).toBe('welcome: help.welcome\n\noldPolicy: help.oldPolicy');
    keys[1] = 'newPolicy';
    expect(await block()).toBe('welcome: help.welcome\n\nnewPolicy: help.newPolicy');
    keysByNamespace.help = ['only'];
    namespaces.push('faq');
    expect(await block()).toBe('only: help.only\n\nq: faq.q');

    const messages: Record<string, string> = { a: 'x' };
    const live = translationCatalog({
      namespaces: ['ns'],
      definitions: [
        { name: 'ns', defaultLocale: 'en', locales: ['en'], messages: { en: messages } } as never,
      ],
    });
    expect(await live.getBlock(ctx, { locale: 'en' })).toBe('a: ns.a');
    messages.b = 'y';
    expect(await live.getBlock(ctx, { locale: 'en' })).toBe('a: ns.a\n\nb: ns.b');
  });
});
