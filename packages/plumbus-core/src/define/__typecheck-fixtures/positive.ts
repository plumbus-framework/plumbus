/**
 * Intentional typecheck SUCCESS for defineTranslation SameKeyMessages.
 */
import { expectTypeOf } from 'vitest';
import type { TranslationDefinition } from '../../../dist/types/translation.js';
import { defineTranslation } from '../../../dist/define/defineTranslation.js';

export const okTwoLocales = defineTranslation({
  name: 'common',
  defaultLocale: 'en',
  locales: ['en', 'he'],
  messages: {
    en: {
      greeting: 'Hello {name}',
      farewell: 'Goodbye',
    },
    he: {
      greeting: 'שלום {name}',
      farewell: 'להתראות',
    },
  },
});

export const okThreeLocales = defineTranslation({
  name: 'common',
  defaultLocale: 'en',
  locales: ['en', 'he', 'fr'],
  messages: {
    en: {
      greeting: 'Hello {name}',
      farewell: 'Goodbye',
    },
    he: {
      greeting: 'שלום {name}',
      farewell: 'להתראות',
    },
    fr: {
      greeting: 'Bonjour {name}',
      farewell: 'Au revoir',
    },
  },
});

// Widened catalogs are checked for matching keys at runtime.
const he: Record<string, string> = { greeting: 'שלום {name}', farewell: 'להתראות' };
const dynamic = defineTranslation({
  name: 'common',
  defaultLocale: 'en',
  locales: ['en', 'he'],
  messages: { en: { greeting: 'Hello {name}', farewell: 'Goodbye' }, he },
});

expectTypeOf(okTwoLocales).toEqualTypeOf<TranslationDefinition>();
expectTypeOf(okThreeLocales).toEqualTypeOf<TranslationDefinition>();
expectTypeOf(dynamic).toEqualTypeOf<TranslationDefinition>();
