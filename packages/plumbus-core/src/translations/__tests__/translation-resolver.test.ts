import { describe, expect, it, vi } from 'vitest';
import { defineTranslation } from '../../define/defineTranslation.js';
import {
  createTranslationResolver,
  createTranslationService,
  TranslationRegistry,
} from '../index.js';

const commonTranslation = defineTranslation({
  name: 'common',
  defaultLocale: 'en',
  locales: ['en', 'he'],
  messages: {
    en: {
      greeting: 'Hello {name}',
      farewell: 'Goodbye',
      items: '{count, plural, one {# item} other {# items}}',
      itemsWithZero: '{count, plural, zero {No items} one {# item} other {# items}}',
      role: '{gender, select, male {He is an admin} female {She is an admin} other {They are an admin}}',
    },
    he: {
      greeting: 'שלום {name}',
      farewell: 'להתראות',
      items: '{count, plural, one {פריט #} two {# פריטים} other {# פריטים}}',
      itemsWithZero: '{count, plural, zero {אין פריטים} one {פריט #} other {# פריטים}}',
      role: '{gender, select, male {הוא מנהל} female {היא מנהלת} other {מנהל/ת}}',
    },
  },
});

const errorsTranslation = defineTranslation({
  name: 'errors',
  defaultLocale: 'en',
  locales: ['en', 'he'],
  messages: {
    en: {
      notFound: 'Not found',
      forbidden: 'Access denied',
    },
    he: {
      notFound: 'לא נמצא',
      forbidden: 'הגישה נדחתה',
    },
  },
});

describe('TranslationRegistry', () => {
  it('resolves simple key in requested locale', () => {
    const registry = new TranslationRegistry();
    registry.register(commonTranslation);
    expect(registry.t('he', 'common.farewell')).toBe('להתראות');
  });

  it('resolves key with interpolation', () => {
    const registry = new TranslationRegistry();
    registry.register(commonTranslation);
    expect(registry.t('en', 'common.greeting', { name: 'World' })).toBe('Hello World');
    expect(registry.t('he', 'common.greeting', { name: 'עולם' })).toBe('שלום עולם');
  });

  it.each([
    ['en', 'common.items', 1, '1 item'],
    ['en', 'common.items', 5, '5 items'],
    ['en', 'common.itemsWithZero', 0, 'No items'],
    ['he', 'common.items', 2, '2 פריטים'],
  ] as const)('resolves %s %s with count %i', (locale, key, count, expected) => {
    const registry = new TranslationRegistry();
    registry.register(commonTranslation);
    expect(registry.t(locale, key, { count })).toBe(expected);
  });

  it('falls back only for missing own messages and preserves empty translations', () => {
    const registry = new TranslationRegistry();
    registry.register({
      ...commonTranslation,
      messages: { en: { greeting: 'Hello {name}', farewell: 'Goodbye' }, he: { farewell: '' } },
    });
    expect(registry.t('he', 'common.greeting', { name: 'Sam' })).toBe('Hello Sam');
    expect(registry.t('he', 'common.farewell')).toBe('');
    expect(registry.t('en', 'common.toString')).toBe('common.toString');
  });

  it('resolves select', () => {
    const registry = new TranslationRegistry();
    registry.register(commonTranslation);
    expect(registry.t('en', 'common.role', { gender: 'male' })).toBe('He is an admin');
    expect(registry.t('en', 'common.role', { gender: 'female' })).toBe('She is an admin');
    expect(registry.t('en', 'common.role', { gender: 'unknown' })).toBe('They are an admin');
  });

  it('falls back to default locale when requested locale is missing', () => {
    const registry = new TranslationRegistry();
    registry.register(commonTranslation);
    expect(registry.t('fr', 'common.farewell')).toBe('Goodbye');
  });

  it('returns key as-is when namespace is unknown', () => {
    const registry = new TranslationRegistry();
    registry.register(commonTranslation);
    expect(registry.t('en', 'unknown.key')).toBe('unknown.key');
  });

  it('returns key as-is when key has no namespace', () => {
    const registry = new TranslationRegistry();
    registry.register(commonTranslation);
    expect(registry.t('en', 'plainkey')).toBe('plainkey');
  });

  it('registers multiple namespaces', () => {
    const registry = new TranslationRegistry();
    registry.registerAll([commonTranslation, errorsTranslation]);
    expect(registry.t('en', 'common.farewell')).toBe('Goodbye');
    expect(registry.t('he', 'errors.notFound')).toBe('לא נמצא');
  });

  it('getNamespaces returns all registered names', () => {
    const registry = new TranslationRegistry();
    registry.registerAll([commonTranslation, errorsTranslation]);
    expect(registry.getNamespaces().sort()).toEqual(['common', 'errors']);
  });

  it('getDefinition returns specific definition', () => {
    const registry = new TranslationRegistry();
    registry.register(commonTranslation);
    expect(registry.getDefinition('common')?.name).toBe('common');
    expect(registry.getDefinition('unknown')).toBeUndefined();
  });

  it('getAllDefinitions returns all', () => {
    const registry = new TranslationRegistry();
    registry.registerAll([commonTranslation, errorsTranslation]);
    expect(registry.getAllDefinitions()).toHaveLength(2);
  });
});

describe('createTranslationResolver', () => {
  it('creates a resolver from definitions', () => {
    const resolver = createTranslationResolver([commonTranslation, errorsTranslation]);
    expect(resolver.t('en', 'common.farewell')).toBe('Goodbye');
    expect(resolver.t('he', 'errors.forbidden')).toBe('הגישה נדחתה');
  });
});

describe('createTranslationService', () => {
  it('creates a locale-bound service', () => {
    const registry = new TranslationRegistry();
    registry.registerAll([commonTranslation, errorsTranslation]);

    const service = createTranslationService(registry, 'he');
    expect(service.locale).toBe('he');
    expect(service.t('common.farewell')).toBe('להתראות');
    expect(service.t('errors.notFound')).toBe('לא נמצא');
  });

  it('locale-bound service still uses interpolation', () => {
    const registry = new TranslationRegistry();
    registry.register(commonTranslation);

    const service = createTranslationService(registry, 'en');
    expect(service.t('common.greeting', { name: 'Alice' })).toBe('Hello Alice');
  });

  it('invalidates cached entries on dynamic re-registration for registry and bound services', () => {
    const registry = new TranslationRegistry();
    registry.register(commonTranslation);

    const heService = createTranslationService(registry, 'he');
    const frService = createTranslationService(registry, 'fr');

    expect(registry.t('en', 'common.greeting', { name: 'A' })).toBe('Hello A');
    expect(heService.t('common.greeting', { name: 'A' })).toBe('שלום A');
    // Unknown locale falls back to defaultLocale ("en")
    expect(frService.t('common.greeting', { name: 'A' })).toBe('Hello A');

    // Re-register updated namespace with new template and new "fr" locale
    registry.register(
      defineTranslation({
        name: 'common',
        defaultLocale: 'en',
        locales: ['en', 'he', 'fr'],
        messages: {
          en: {
            greeting: 'Hi {name}!',
            farewell: 'Bye',
          },
          he: {
            greeting: 'היי {name}!',
            farewell: 'ביי',
          },
          fr: {
            greeting: 'Bonjour {name}!',
            farewell: 'Au revoir',
          },
        },
      }),
    );

    expect(registry.t('en', 'common.greeting', { name: 'A' })).toBe('Hi A!');
    expect(heService.t('common.greeting', { name: 'A' })).toBe('היי A!');
    expect(frService.t('common.greeting', { name: 'A' })).toBe('Bonjour A!');
    // Removed key now returns key as-is
    expect(heService.t('common.items', { count: 2 })).toBe('common.items');
  });

  it('follows messages changed in a definition that was not frozen by defineTranslation', () => {
    const messages: Record<string, string> = { refund: '{days} days: 30' };
    const registry = new TranslationRegistry();
    registry.register({
      name: 'policy',
      defaultLocale: 'en',
      locales: ['en'],
      messages: { en: messages },
    } as never);
    const service = createTranslationService(registry, 'en');
    expect(service.t('policy.refund', { days: 'x' })).toBe('x days: 30');
    messages.refund = '{days} days: 14';
    expect(service.t('policy.refund', { days: 'x' })).toBe('x days: 14');
    expect(registry.t('en', 'policy.refund')).toBe('{days} days: 14');
  });

  it('handles plural edge cases: negative, zero, float, numeric/non-numeric strings, multiple #, exact match, missing param', () => {
    const edgeDef = defineTranslation({
      name: 'edge',
      defaultLocale: 'en',
      locales: ['en'],
      messages: {
        en: {
          noZero: '{count, plural, one {# item} other {# items}}',
          multiHash: '{count, plural, one {# of # item} other {# of # items}}',
          exactMatch: '{count, plural, =0 {Empty} =-1 {Negative one} one {# item} other {# items}}',
          emptyBranches: '{count, plural, }',
          selectNoOther: '{role, select, admin {Admin}}',
          selectEmpty: '{role, select, }',
          fourParams: '{a}-{b}-{c}-{d}-{a}',
          unclosed: 'Hello {name',
          emptyBrace: 'Hello {}',
          staticText: 'Static value',
          empty: '',
        },
      },
    });

    const registry = new TranslationRegistry();
    registry.register(edgeDef);
    const svc = createTranslationService(registry, 'en');

    // Negative, zero (without zero branch -> falls back to other), float, strings, missing
    expect(svc.t('edge.noZero', { count: -3 })).toBe('-3 items');
    expect(svc.t('edge.noZero', { count: 0 })).toBe('0 items');
    expect(svc.t('edge.noZero', { count: 1.5 })).toBe('1.5 items');
    expect(svc.t('edge.noZero', { count: '1' })).toBe('1 item');
    expect(svc.t('edge.noZero', { count: 'abc' })).toBe('NaN items');
    expect(svc.t('edge.noZero', {})).toBe('{count, plural, one {# item} other {# items}}');

    // Multiple # replacements in a single branch
    expect(svc.t('edge.multiHash', { count: 1 })).toBe('1 of 1 item');
    expect(svc.t('edge.multiHash', { count: 7 })).toBe('7 of 7 items');

    // Exact matchers (=0, =-1)
    expect(svc.t('edge.exactMatch', { count: 0 })).toBe('Empty');
    expect(svc.t('edge.exactMatch', { count: -1 })).toBe('Negative one');
    expect(svc.t('edge.exactMatch', { count: 1 })).toBe('1 item');
    expect(svc.t('edge.exactMatch', { count: 4 })).toBe('4 items');

    // Malformed / empty ICU blocks
    expect(svc.t('edge.emptyBranches', { count: 5 })).toBe('5');
    expect(svc.t('edge.emptyBranches', {})).toBe('{count, plural, }');
    expect(svc.t('edge.selectNoOther', { role: 'guest' })).toBe('guest');
    expect(svc.t('edge.selectNoOther', {})).toBe('{role, select, admin {Admin}}');
    expect(svc.t('edge.selectEmpty', { role: 'toString' })).toBe('toString');
    expect(svc.t('edge.selectNoOther', { role: 'constructor' })).toBe('constructor');

    // 4+ and repeated placeholders, missing params, malformed braces, static with params
    expect(svc.t('edge.fourParams', { a: '1', b: '2', c: '3', d: '4' })).toBe('1-2-3-4-1');
    expect(svc.t('edge.fourParams', { a: '1', c: '3' })).toBe('1-{b}-3-{d}-1');
    expect(svc.t('edge.unclosed', { name: 'World' })).toBe('Hello {name');
    expect(svc.t('edge.emptyBrace', { a: '1' })).toBe('Hello {}');
    expect(svc.t('edge.staticText', { unused: 'x' })).toBe('Static value');
    expect(svc.t('edge.empty', { unused: 'x' })).toBe('');
    // Prototype keys on message catalog never leak Object.prototype
    expect(svc.t('edge.toString')).toBe('edge.toString');
    expect(svc.t('edge.constructor')).toBe('edge.constructor');
  });

  it('falls back per-key to defaultLocale when a locale catalog omits a key', () => {
    const registry = new TranslationRegistry();
    // Register a partial manual definition (e.g. runtime fallback scenario)
    registry.register({
      name: 'partial',
      defaultLocale: 'en',
      locales: ['en', 'he'],
      messages: {
        en: { present: 'EN present', onlyEn: 'Hello {name}' },
        he: { present: 'HE present' },
      },
    });

    const he = createTranslationService(registry, 'he');
    expect(he.t('partial.present')).toBe('HE present');
    expect(he.t('partial.onlyEn', { name: 'Dana' })).toBe('Hello Dana');
    expect(he.t('partial.missing')).toBe('partial.missing');
  });

  it('handles a huge catalog (20 locales x 5,000 keys = 100,000 entries)', () => {
    const locales = Array.from({ length: 20 }, (_, i) => (i === 0 ? 'en' : `loc${i}`));
    const messages: Record<string, Record<string, string>> = {};
    for (const loc of locales) {
      const catalog: Record<string, string> = {};
      for (let k = 0; k < 5000; k++) {
        catalog[`k_${k}`] =
          k % 2 === 0
            ? `[${loc}] Static ${k}`
            : `[${loc}] {count, plural, zero {None} one {# row} other {# rows}} for {user}`;
      }
      messages[loc] = catalog;
    }

    const def = defineTranslation({ name: 'huge', defaultLocale: 'en', locales, messages });
    const registry = new TranslationRegistry();
    registry.register(def);

    const svc = createTranslationService(registry, 'loc19');
    expect(svc.t('huge.k_0')).toBe('[loc19] Static 0');
    expect(svc.t('huge.k_4998', { unused: 1 })).toBe('[loc19] Static 4998');
    expect(svc.t('huge.k_4999', { count: 0, user: 'Ada' })).toBe('[loc19] None for Ada');
    expect(svc.t('huge.k_4999', { count: 1, user: 'Ada' })).toBe('[loc19] 1 row for Ada');
    expect(svc.t('huge.k_4999', { count: 9, user: 'Ada' })).toBe('[loc19] 9 rows for Ada');
    // Unknown locale falls back to en
    expect(registry.t('unknown-loc', 'huge.k_4999', { count: 2, user: 'Ada' })).toBe(
      '[en] 2 rows for Ada',
    );
  });

  it('delegates to TranslationRegistry subclass t() overrides and spies', () => {
    const calls: Array<{ locale: string; key: string }> = [];
    class AuditedTranslationRegistry extends TranslationRegistry {
      override t(locale: string, key: string, params?: Record<string, string | number>): string {
        calls.push({ locale, key });
        return `[audited] ${super.t(locale, key, params)}`;
      }
    }

    const subclassRegistry = new AuditedTranslationRegistry();
    subclassRegistry.register(commonTranslation);
    const subService = createTranslationService(subclassRegistry, 'en');

    expect(subService.t('common.greeting', { name: 'World' })).toBe('[audited] Hello World');
    expect(calls).toEqual([{ locale: 'en', key: 'common.greeting' }]);

    // vi.spyOn attached BEFORE createTranslationService
    const registryBefore = new TranslationRegistry();
    registryBefore.register(commonTranslation);
    const spyBefore = vi.spyOn(registryBefore, 't');
    const serviceBefore = createTranslationService(registryBefore, 'he');
    expect(serviceBefore.t('common.farewell')).toBe('להתראות');
    expect(spyBefore).toHaveBeenCalledWith('he', 'common.farewell', undefined);

    // vi.spyOn attached AFTER createTranslationService
    const registryAfter = new TranslationRegistry();
    registryAfter.register(commonTranslation);
    const serviceAfter = createTranslationService(registryAfter, 'en');
    const spyAfter = vi.spyOn(registryAfter, 't');
    expect(serviceAfter.t('common.greeting', { name: 'Ada' })).toBe('Hello Ada');
    expect(spyAfter).toHaveBeenCalledWith('en', 'common.greeting', { name: 'Ada' });
  });

  it('reads parameters a class instance inherits', () => {
    class Person {
      get name() {
        return 'Ann';
      }
    }
    const registry = new TranslationRegistry();
    registry.register(
      defineTranslation({
        name: 'greet',
        defaultLocale: 'en',
        locales: ['en'],
        messages: { en: { hi: 'Hi {name}' } },
      }),
    );
    const svc = createTranslationService(registry, 'en');
    expect(svc.t('greet.hi', new Person() as never)).toBe('Hi Ann');
  });

  it('never leaks Object.prototype properties for prototype placeholder names', () => {
    const protoDef = defineTranslation({
      name: 'proto',
      defaultLocale: 'en',
      locales: ['en'],
      messages: {
        en: {
          one: 'val={toString}',
          two: '{toString}-{constructor}',
          three: '{toString}-{constructor}-{__proto__}',
          four: '{toString}-{constructor}-{__proto__}-{valueOf}',
          plural: '{toString, plural, one {# item} other {# items}}',
          select: '{constructor, select, admin {Admin} other {Fallback}}',
          mixed: '{__proto__} {count, plural, one {#} other {#}}',
        },
      },
    });

    const registry = new TranslationRegistry();
    registry.register(protoDef);
    const svc = createTranslationService(registry, 'en');

    expect(svc.t('proto.one', {})).toBe('val={toString}');
    expect(svc.t('proto.two', {})).toBe('{toString}-{constructor}');
    expect(svc.t('proto.three', {})).toBe('{toString}-{constructor}-{__proto__}');
    expect(svc.t('proto.four', {})).toBe('{toString}-{constructor}-{__proto__}-{valueOf}');
    expect(svc.t('proto.plural', {})).toBe('{toString, plural, one {# item} other {# items}}');
    expect(svc.t('proto.select', {})).toBe('{constructor, select, admin {Admin} other {Fallback}}');
    expect(svc.t('proto.mixed', { count: 2 })).toBe('{__proto__} 2');

    // Explicit own properties still interpolate normally
    expect(svc.t('proto.one', { toString: 'ok' })).toBe('val=ok');
    expect(svc.t('proto.select', { constructor: 'admin' })).toBe('Admin');
  });

  it('delegates registerAll() through subclass register() overrides and spies', () => {
    class PrefixedTranslationRegistry extends TranslationRegistry {
      override register(definition: typeof commonTranslation): void {
        super.register({
          ...definition,
          name: `prefixed_${definition.name}`,
        });
      }
    }

    const subclassRegistry = new PrefixedTranslationRegistry();
    subclassRegistry.registerAll([commonTranslation, errorsTranslation]);
    expect(subclassRegistry.getNamespaces().sort()).toEqual(['prefixed_common', 'prefixed_errors']);
    expect(subclassRegistry.t('en', 'prefixed_common.farewell')).toBe('Goodbye');
    expect(subclassRegistry.t('he', 'prefixed_errors.notFound')).toBe('לא נמצא');

    const spiedRegistry = new TranslationRegistry();
    const registerSpy = vi.spyOn(spiedRegistry, 'register');
    spiedRegistry.registerAll([commonTranslation, errorsTranslation]);
    expect(registerSpy).toHaveBeenCalledTimes(2);
    expect(registerSpy).toHaveBeenNthCalledWith(1, commonTranslation);
    expect(registerSpy).toHaveBeenNthCalledWith(2, errorsTranslation);
    expect(spiedRegistry.t('en', 'common.farewell')).toBe('Goodbye');
    expect(spiedRegistry.t('he', 'errors.notFound')).toBe('לא נמצא');
  });

  it('discovers and freezes non-enumerable undeclared locale catalogs with order-independent resolution', () => {
    const messages: Record<string, Record<string, string>> = {
      en: { greeting: 'Hello {name}', farewell: 'Goodbye' },
      he: { greeting: 'שלום {name}', farewell: 'להתראות' },
    };
    const hiddenFrench = { greeting: 'Bonjour {name}', farewell: 'Au revoir' };
    Object.defineProperty(messages, 'fr', {
      value: hiddenFrench,
      enumerable: false,
      configurable: true,
      writable: true,
    });

    const def = defineTranslation({
      name: 'hidden',
      defaultLocale: 'en',
      locales: ['en', 'he'],
      messages,
    });

    expect(Object.isFrozen(def.messages)).toBe(true);
    expect(Object.isFrozen(def.messages.fr)).toBe(true);

    // Order 1: resolve non-enumerable undeclared locale ("fr") before unknown locale ("de")
    const registryFrFirst = new TranslationRegistry();
    registryFrFirst.register(def);
    expect(registryFrFirst.t('fr', 'hidden.greeting', { name: 'Ada' })).toBe('Bonjour Ada');
    expect(registryFrFirst.t('de', 'hidden.greeting', { name: 'Ada' })).toBe('Hello Ada');
    expect(registryFrFirst.t('fr', 'hidden.farewell')).toBe('Au revoir');
    expect(registryFrFirst.t('de', 'hidden.farewell')).toBe('Goodbye');

    // Order 2: resolve unknown locale ("de") before non-enumerable undeclared locale ("fr")
    const registryDeFirst = new TranslationRegistry();
    registryDeFirst.register(def);
    expect(registryDeFirst.t('de', 'hidden.greeting', { name: 'Ada' })).toBe('Hello Ada');
    expect(registryDeFirst.t('fr', 'hidden.greeting', { name: 'Ada' })).toBe('Bonjour Ada');
    expect(registryDeFirst.t('de', 'hidden.farewell')).toBe('Goodbye');
    expect(registryDeFirst.t('fr', 'hidden.farewell')).toBe('Au revoir');

    // Bound services exhibit the same order-independent behavior
    const svcRegistry = new TranslationRegistry();
    svcRegistry.register(def);
    const frSvc = createTranslationService(svcRegistry, 'fr');
    const deSvc = createTranslationService(svcRegistry, 'de');
    expect(frSvc.t('hidden.farewell')).toBe('Au revoir');
    expect(deSvc.t('hidden.farewell')).toBe('Goodbye');
  });
});
