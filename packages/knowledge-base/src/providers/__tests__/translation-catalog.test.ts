import { describe, expect, it, vi } from 'vitest';
import { createExecutionContext } from '@plumbus/core';
import type { TranslationDefinition } from '@plumbus/core';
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

  it('evaluates keyFilter once per key at factory time on the default path', async () => {
    const keyFilter = vi.fn((key: string) => key === 'greeting');
    const ctx = createExecutionContext({
      auth: createTestAuth(),
      data: createTestData(),
      translations: { locale: 'en', t: (k) => `live:${k}` },
    });

    const provider = translationCatalog({
      namespaces: ['common'],
      definitions: [helpTranslations],
      keyFilter,
    });

    const first = await provider.getBlock(ctx, { locale: 'en' });
    const second = await provider.getBlock(ctx, { locale: 'he' });

    expect(first).toBe('greeting: live:common.greeting');
    expect(second).toBe('greeting: שלום');
    // Only two keys ('greeting', 'farewell') evaluated once during factory setup.
    expect(keyFilter).toHaveBeenCalledTimes(2);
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
});
