import { describe, expect, it } from 'vitest';
import { defineTranslation } from '../defineTranslation.js';

describe('defineTranslation', () => {
  const validConfig = () => ({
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

  it('creates a valid translation definition', () => {
    const translation = defineTranslation(validConfig());
    expect(translation.name).toBe('common');
    expect(translation.defaultLocale).toBe('en');
    expect(translation.locales).toEqual(['en', 'he']);
  });

  it('freezes the returned definition, locales, messages, and each locale catalog', () => {
    const translation = defineTranslation(validConfig());
    expect(Object.isFrozen(translation)).toBe(true);
    expect(Object.isFrozen(translation.locales)).toBe(true);
    expect(Object.isFrozen(translation.messages)).toBe(true);
    expect(Object.isFrozen(translation.messages.en)).toBe(true);
    expect(Object.isFrozen(translation.messages.he)).toBe(true);
  });

  it('throws if name is missing', () => {
    expect(() => defineTranslation({ ...validConfig(), name: '' })).toThrow(
      'Translation name is required',
    );
  });

  it('throws if defaultLocale is missing', () => {
    expect(() => defineTranslation({ ...validConfig(), defaultLocale: '' })).toThrow(
      'defaultLocale is required',
    );
  });

  it('throws if locales is empty', () => {
    expect(() => defineTranslation({ ...validConfig(), locales: [] })).toThrow(
      'locales must be a non-empty array',
    );
  });

  it('throws if defaultLocale is not in locales', () => {
    expect(() => defineTranslation({ ...validConfig(), defaultLocale: 'fr' })).toThrow(
      'defaultLocale "fr" must be included in locales',
    );
  });

  it('throws if a declared locale is missing messages', () => {
    expect(() =>
      defineTranslation({
        ...validConfig(),
        locales: ['en', 'he', 'fr'],
      }),
    ).toThrow('missing messages for declared locale "fr"');
  });

  it('throws if a locale is missing keys', () => {
    expect(() =>
      defineTranslation({
        ...validConfig(),
        // cast: intentionally mismatched keys to exercise runtime validation
        messages: {
          en: { greeting: 'Hello', farewell: 'Goodbye' },
          he: { greeting: 'שלום' },
        } as Record<string, Record<string, string>>,
      }),
    ).toThrow('locale "he" is missing keys: ["farewell"]');
  });

  it('throws if a locale has extra keys', () => {
    expect(() =>
      defineTranslation({
        ...validConfig(),
        // cast: intentionally mismatched keys to exercise runtime validation
        messages: {
          en: { greeting: 'Hello' },
          he: { greeting: 'שלום', extra: 'תוספת' },
        } as Record<string, Record<string, string>>,
      }),
    ).toThrow('locale "he" has extra keys not in default locale: ["extra"]');
  });

  it('accepts single-locale definition', () => {
    const translation = defineTranslation({
      name: 'simple',
      defaultLocale: 'en',
      locales: ['en'],
      messages: {
        en: { hello: 'Hello' },
      },
    });
    expect(translation.name).toBe('simple');
  });

  it('accepts three or more locales', () => {
    const translation = defineTranslation({
      name: 'multi',
      defaultLocale: 'en',
      locales: ['en', 'he', 'fr'],
      messages: {
        en: { hello: 'Hello' },
        he: { hello: 'שלום' },
        fr: { hello: 'Bonjour' },
      },
    });
    expect(translation.locales).toHaveLength(3);
  });

  it('reports multiple missing keys sorted alphabetically', () => {
    expect(() =>
      defineTranslation({
        name: 'sorted',
        defaultLocale: 'en',
        locales: ['en', 'he'],
        messages: {
          en: { zeta: 'Z', alpha: 'A', middle: 'M' },
          he: { middle: 'מ' },
        } as Record<string, Record<string, string>>,
      }),
    ).toThrow('Translation "sorted": locale "he" is missing keys: ["alpha", "zeta"]');
  });

  it('reports multiple extra keys sorted alphabetically', () => {
    expect(() =>
      defineTranslation({
        name: 'sortedExtra',
        defaultLocale: 'en',
        locales: ['en', 'he'],
        messages: {
          en: { ok: 'OK' },
          he: { ok: 'בסדר', zExtra: 'Z', aExtra: 'A' },
        } as Record<string, Record<string, string>>,
      }),
    ).toThrow(
      'Translation "sortedExtra": locale "he" has extra keys not in default locale: ["aExtra", "zExtra"]',
    );
  });

  it('reports missing keys before extra keys when both occur', () => {
    expect(() =>
      defineTranslation({
        name: 'both',
        defaultLocale: 'en',
        locales: ['en', 'he'],
        messages: {
          en: { required: 'Required' },
          he: { extra: 'Extra' },
        } as Record<string, Record<string, string>>,
      }),
    ).toThrow('Translation "both": locale "he" is missing keys: ["required"]');
  });

  it('throws when a message value is not a string in default or secondary locale', () => {
    expect(() =>
      defineTranslation({
        name: 'badDefault',
        defaultLocale: 'en',
        locales: ['en', 'he'],
        messages: {
          en: { greeting: 123 as unknown as string },
          he: { greeting: 'שלום' },
        },
      }),
    ).toThrow('Translation "badDefault": messages.en.greeting must be a string');

    expect(() =>
      defineTranslation({
        name: 'badSecondary',
        defaultLocale: 'en',
        locales: ['en', 'he'],
        messages: {
          en: { greeting: 'Hello' },
          he: { greeting: null as unknown as string },
        },
      }),
    ).toThrow('Translation "badSecondary": messages.he.greeting must be a string');
  });

  it('validates and freezes a huge catalog (20 locales x 5,000 keys)', () => {
    const locales = Array.from({ length: 20 }, (_, i) => (i === 0 ? 'en' : `loc${i}`));
    const messages: Record<string, Record<string, string>> = {};
    for (const loc of locales) {
      const m: Record<string, string> = {};
      for (let k = 0; k < 5000; k++) {
        m[`k_${k}`] = `${loc}:${k}`;
      }
      messages[loc] = m;
    }

    const def = defineTranslation({ name: 'huge', defaultLocale: 'en', locales, messages });
    expect(def.locales).toHaveLength(20);
    expect(Object.isFrozen(def)).toBe(true);
    expect(Object.isFrozen(def.messages.loc19)).toBe(true);
    expect(def.messages.loc19?.k_4999).toBe('loc19:4999');
  });

  it('deeply freezes nested objects inside extra properties and undeclared locale catalogs', () => {
    const extraNested = { deep: { flag: true }, list: [{ id: 1 }] };
    const undeclaredCatalog = { nested: { label: 'Bonjour' } };

    const rawConfig = {
      ...validConfig(),
      metadata: extraNested,
      messages: {
        ...validConfig().messages,
        fr: undeclaredCatalog,
      },
    } as unknown as Parameters<typeof defineTranslation>[0];

    const def = defineTranslation(rawConfig) as unknown as {
      metadata: typeof extraNested;
      messages: {
        en: Record<string, string>;
        he: Record<string, string>;
        fr: typeof undeclaredCatalog;
      };
    };

    expect(Object.isFrozen(def)).toBe(true);
    expect(Object.isFrozen(def.messages.en)).toBe(true);
    expect(Object.isFrozen(def.messages.he)).toBe(true);
    expect(Object.isFrozen(def.metadata)).toBe(true);
    expect(Object.isFrozen(def.metadata.deep)).toBe(true);
    expect(Object.isFrozen(def.metadata.list)).toBe(true);
    expect(Object.isFrozen(def.metadata.list[0])).toBe(true);
    expect(Object.isFrozen(def.messages.fr)).toBe(true);
    expect(Object.isFrozen(def.messages.fr.nested)).toBe(true);
  });

  it('freezes non-enumerable undeclared locale catalogs', () => {
    const hiddenCatalog = { greeting: 'Bonjour', nested: { label: 'Salut' } };
    const messages = { ...validConfig().messages };
    Object.defineProperty(messages, 'fr', {
      value: hiddenCatalog,
      enumerable: false,
      configurable: true,
      writable: true,
    });

    const def = defineTranslation({
      ...validConfig(),
      messages,
    } as unknown as Parameters<typeof defineTranslation>[0]) as unknown as {
      messages: { fr: typeof hiddenCatalog };
    };

    expect(Object.isFrozen(def.messages)).toBe(true);
    expect(Object.isFrozen(def.messages.fr)).toBe(true);
    expect(Object.isFrozen(def.messages.fr.nested)).toBe(true);
  });
});
