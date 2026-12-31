import type { TranslationDefinition } from '@plumbus/core';
import { describe, expect, it } from 'vitest';
import { generateTranslationModule } from '../translation-generator.js';

const sampleDefinitions: TranslationDefinition[] = [
  {
    name: 'common',
    defaultLocale: 'en',
    locales: ['en', 'he'],
    messages: {
      en: { 'nav.home': 'Home' },
      he: { 'nav.home': 'בית' },
    },
  },
];

describe('generateTranslationModule', () => {
  it('emits a single messages.ts by default', () => {
    const files = generateTranslationModule(sampleDefinitions);
    const paths = files.map((f) => f.path);

    expect(paths).toContain('i18n/messages.ts');
    expect(paths).not.toContain('i18n/locales/en.ts');
    expect(files.find((f) => f.path === 'i18n/messages.ts')?.content).toContain('"nav"');
  });

  it('emits keys.ts and global.ts AppConfig augmentation', () => {
    const files = generateTranslationModule(sampleDefinitions);
    const paths = files.map((f) => f.path);

    expect(paths).toContain('i18n/keys.ts');
    expect(paths).toContain('i18n/global.ts');
    expect(paths).not.toContain('i18n/next-intl.d.ts');

    const keys = files.find((f) => f.path === 'i18n/keys.ts')?.content ?? '';
    expect(keys).toContain('export type Messages');
    expect(keys).toContain('typeof import("./messages").messages');
    expect(keys).toContain('export type Namespace');
    expect(keys).toContain('export type MessageKeyOf');
    expect(keys).toContain('export type MessageArgsOf');
    expect(keys).toContain('import type { ICUArgs } from "@plumbus/ui/next-intl"');
    expect(keys).toContain('export type I18nKey');

    const aug = files.find((f) => f.path === 'i18n/global.ts')?.content ?? '';
    expect(aug).toContain('declare module "next-intl"');
    expect(aug).toContain('interface AppConfig');
    expect(aug).toContain('Messages: (typeof messages)[typeof defaultLocale]');
    expect(aug).not.toMatch(/\sas\s+/);
  });

  it('emits cast-free provider, request, and locale helpers', () => {
    const files = generateTranslationModule(sampleDefinitions);
    const provider = files.find((f) => f.path === 'i18n/provider.tsx')?.content ?? '';
    const request = files.find((f) => f.path === 'i18n/request.ts')?.content ?? '';
    const config = files.find((f) => f.path === 'i18n/config.ts')?.content ?? '';
    const index = files.find((f) => f.path === 'i18n/index.ts')?.content ?? '';

    expect(provider).not.toMatch(/\sas\s+Locale\b/);
    expect(request).not.toMatch(/\sas\s+Locale\b/);
    // zod stays out of config.ts: its schemas come from a side-effect-free module.
    expect(config).not.toContain('@plumbus/core/zod');
    expect(config).toContain('export { localeSchema, rtlLocaleSchema } from "./schema/locale"');
    expect(config).toContain('export function isLocale');
    expect(config).toContain('export function localeDir');
    expect(config).toContain('? "rtl" : "ltr"');
    expect(config).toContain('export const defaultLocale = "en" as const satisfies Locale');
    expect(config).not.toMatch(/defaultLocale:\s*Locale\s*=/);
    expect(provider).toContain('isLocale(stored)');
    expect(provider).toContain('localeDir(locale)');
    expect(provider).not.toContain('isRtlLocale');
    expect(request).toContain('isLocale(requested)');
    expect(index).toContain('localeSchema');
    expect(index).toContain('localeDir');
  });

  it('emits a catalog-typed useTranslations wrapper from index', () => {
    const index =
      generateTranslationModule(sampleDefinitions).find((f) => f.path === 'i18n/index.ts')
        ?.content ?? '';
    expect(index).toContain('useFormatter');
    expect(index).toContain('TranslationsFor<N>');
    expect(index).toContain('export type TranslationsFor');
    expect(index).toContain('[Args] extends [infer A]');
    expect(index).toContain('keyof A extends never');
    expect(index).toContain('? []');
    expect(index).toContain('[values?: A]');
    expect(index).toContain('[values: A]');
    expect(index).toContain('useCatalogTranslations');
    expect(index).not.toMatch(/\sas\s+(?:Locale|any|unknown|const)\b/);
    expect(index).toContain('export type {');
    expect(index).toContain('MessageArgsOf');
    expect(index).toContain('MessageKeyOf');
  });

  it('memoizes the useTranslations wrapper so `t` keeps a stable identity', () => {
    // Regression: an unmemoized wrapper returned a NEW `t` on every render.
    // Any timer effect listing `t` in its deps inside a component that
    // re-renders faster than the timer period (1s elapsed clock vs 5s poll)
    // was torn down every render and never fired — a frozen UI with a silent
    // console. The emitted hook must memoize its return on [translator].
    const index =
      generateTranslationModule(sampleDefinitions).find((f) => f.path === 'i18n/index.ts')
        ?.content ?? '';
    expect(index).toContain('import { useMemo } from "react";');
    expect(index).toContain('return useMemo(() => {');
    expect(index).toContain('}, [translator]);');
  });

  it('emits TranslatedText brand and brands t()/markup return types', () => {
    const files = generateTranslationModule(sampleDefinitions);
    const paths = files.map((f) => f.path);

    expect(paths).toContain('i18n/translated-text.ts');

    const brand = files.find((f) => f.path === 'i18n/translated-text.ts')?.content ?? '';
    expect(brand).toContain('declare const translatedTextBrand: unique symbol');
    expect(brand).toContain('export type TranslatedText');
    expect(brand).toContain('export function brandTranslatedText');
    expect(brand).toContain('return value as TranslatedText');

    const index = files.find((f) => f.path === 'i18n/index.ts')?.content ?? '';
    expect(index).toContain('import { brandTranslatedText } from "./translated-text"');
    expect(index).toContain('import type { TranslatedText } from "./translated-text"');
    expect(index).toContain('export type { TranslatedText } from "./translated-text"');
    expect(index).not.toContain('export { brandTranslatedText');
    expect(index).toContain('): TranslatedText {');
    expect(index).toContain('return brandTranslatedText(translator(key, ...args))');
    expect(index).toContain(
      '): TranslatedText => brandTranslatedText(translator.markup(key, ...args))',
    );
    expect(index).toContain('): ReactNode => translator.rich(key, ...args)');

    const aug = files.find((f) => f.path === 'i18n/global.ts')?.content ?? '';
    expect(aug).toContain('Messages: (typeof messages)[typeof defaultLocale]');
    expect(aug).not.toContain('TranslatedText');
  });

  it('emits localeDir as ltr-only when no RTL locales are configured', () => {
    const ltrOnly: TranslationDefinition[] = [
      {
        name: 'common',
        defaultLocale: 'en',
        locales: ['en', 'fr'],
        messages: {
          en: { save: 'Save' },
          fr: { save: 'Enregistrer' },
        },
      },
    ];
    const config =
      generateTranslationModule(ltrOnly).find((f) => f.path === 'i18n/config.ts')?.content ?? '';
    expect(config).not.toContain('rtlLocaleSchema');
    expect(config).toContain('export function localeDir(_locale: Locale): "rtl" | "ltr"');
    expect(config).toContain('return "ltr"');
  });

  it('emits per-locale bundles when splitLocaleBundles is enabled', () => {
    const files = generateTranslationModule(sampleDefinitions, { splitLocaleBundles: true });
    const paths = files.map((f) => f.path);

    expect(paths).toContain('i18n/locales/en.ts');
    expect(paths).toContain('i18n/locales/he.ts');
    expect(paths).toContain('i18n/messages.ts');

    const enBundle = files.find((f) => f.path === 'i18n/locales/en.ts')?.content ?? '';
    expect(enBundle).toContain('export const localeMessages');
    expect(enBundle).toContain('"common"');

    const aggregator = files.find((f) => f.path === 'i18n/messages.ts')?.content ?? '';
    expect(aggregator).toContain('from "./locales/en"');
    expect(aggregator).toContain('from "./locales/he"');
    expect(aggregator).not.toMatch(/"nav":\s*\{/);
  });
});

describe('generateProvider (via generateTranslationModule)', () => {
  const providerContent = () =>
    generateTranslationModule(sampleDefinitions).find((f) => f.path === 'i18n/provider.tsx')
      ?.content ?? '';

  it('emits an optional initialLocale prop used for initial state', () => {
    const c = providerContent();
    expect(c).toContain('initialLocale?: Locale');
    expect(c).toContain('useState<Locale>(initialLocale ?? defaultLocale)');
  });

  it('persists locale to both cookie and localStorage', () => {
    const c = providerContent();
    expect(c).toContain('function persistLocale');
    expect(c).toContain('document.cookie');
    expect(c).toContain('localStorage.setItem(LOCALE_STORAGE_KEY');
  });

  it('reads localStorage on mount and re-syncs the cookie when it differs from initialLocale', () => {
    const c = providerContent();
    expect(c).not.toContain('if (initialLocale) return;');
    expect(c).toContain('localStorage.getItem(LOCALE_STORAGE_KEY)');
    expect(c).toContain('initialLocale !== undefined && stored !== initialLocale');
  });

  it('marks the persisted cookie secure over https', () => {
    const c = providerContent();
    expect(c).toContain('location.protocol === "https:"');
    expect(c).toContain('samesite=lax');
  });

  it('wires missing-message fallback helpers on NextIntlClientProvider', () => {
    const c = providerContent();
    expect(c).toContain('getMissingMessageFallback');
    expect(c).toContain('onTranslationError');
    expect(c).toContain('onError={onTranslationError}');
    expect(c).toContain('getMessageFallback={getMissingMessageFallback}');
  });
});

describe('generateRequestConfig (via generateTranslationModule)', () => {
  const requestContent = (options?: { serverLocaleCookie?: boolean }) =>
    generateTranslationModule(sampleDefinitions, options).find((f) => f.path === 'i18n/request.ts')
      ?.content ?? '';

  it('resolves locale from requestLocale only by default (no next/headers import)', () => {
    const c = requestContent();
    expect(c).not.toContain('next/headers');
    expect(c).not.toContain('cookies()');
    expect(c).not.toContain('LOCALE_COOKIE_KEY');
    expect(c).toContain('isLocale(requested)');
    expect(c).toContain('const locale: Locale =');
  });

  it('reads the locale cookie via next/headers when serverLocaleCookie is enabled', () => {
    const c = requestContent({ serverLocaleCookie: true });
    expect(c).toContain('import { cookies } from "next/headers"');
    expect(c).toContain('const LOCALE_COOKIE_KEY = "plumbus-ui-locale"');
    expect(c).toContain('requested ?? fromCookie ?? defaultLocale');
    expect(c).toContain('isLocale(candidate)');
  });

  it('wires missing-message fallback helpers in request config', () => {
    const c = requestContent();
    expect(c).toContain('onError: onTranslationError');
    expect(c).toContain('getMessageFallback: getMissingMessageFallback');
  });

  it('side-effect-imports global.ts so AppConfig is in the TypeScript graph', () => {
    expect(requestContent()).toContain('import "./global"');
    expect(requestContent({ serverLocaleCookie: true })).toContain('import "./global"');
  });
});

describe('generateTranslationModule defaultLocale consistency', () => {
  it('throws when namespaces disagree on defaultLocale', () => {
    const diverging: TranslationDefinition[] = [
      {
        name: 'common',
        defaultLocale: 'en',
        locales: ['en'],
        messages: { en: { save: 'Save' } },
      },
      {
        name: 'auth',
        defaultLocale: 'he',
        locales: ['he', 'en'],
        messages: {
          he: { login: 'התחבר' },
          en: { login: 'Log in' },
        },
      },
    ];
    expect(() => generateTranslationModule(diverging)).toThrow(/must share the same defaultLocale/);
  });
});

describe('locale helpers without zod in config.ts', () => {
  const files = generateTranslationModule(sampleDefinitions);
  const config = files.find((f) => f.path === 'i18n/config.ts')?.content ?? '';
  const schema = files.find((f) => f.path === 'i18n/schema/locale.ts')?.content ?? '';

  it('keeps the zod schemas, in a module marked side-effect free', () => {
    expect(schema).toContain('import { z } from "@plumbus/core/zod"');
    expect(schema).toMatch(/export const localeSchema = z\.enum\(\[/);
    expect(schema).toMatch(/export const rtlLocaleSchema = z\.enum\(\[/);
    const pkg = files.find((f) => f.path === 'i18n/schema/package.json')?.content ?? '';
    expect(JSON.parse(pkg)).toEqual({ sideEffects: false });
  });

  it('answers isLocale and localeDir exactly as the schemas do', async () => {
    const ts = (await import('typescript')).default;
    const { z } = await import('zod');
    const js = ts.transpileModule(
      config.replace(/^export \{[^}]*\} from "\.\/schema\/locale";$/m, ''),
      {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
      },
    ).outputText;
    const mod: Record<string, any> = {};
    new Function('exports', js)(mod);
    const localeSchema = z.enum(mod.locales);
    for (const value of [...mod.locales, 'xx', '', 'EN', 'he-IL']) {
      expect(mod.isLocale(value)).toBe(localeSchema.safeParse(value).success);
    }
    for (const locale of mod.locales) {
      expect(mod.localeDir(locale)).toBe(mod.rtlLocales.includes(locale) ? 'rtl' : 'ltr');
    }
  });
});

describe('serverMessages', () => {
  const files = generateTranslationModule(sampleDefinitions, { serverMessages: true });
  const provider = files.find((f) => f.path === 'i18n/provider.tsx')?.content ?? '';

  it('emits per-locale bundles and keeps messages.ts for the server', () => {
    expect(files.some((f) => f.path === 'i18n/locales/en.ts')).toBe(true);
    expect(files.some((f) => f.path === 'i18n/messages.ts')).toBe(true);
  });

  it('keeps every catalog out of the provider: initialMessages, other locales on switch', () => {
    expect(provider).toContain('import type { messages } from "./messages"');
    expect(provider).not.toMatch(/^import \{ messages \}/m);
    expect(provider).toContain('initialMessages?: LocaleCatalog');
    expect(provider).toContain(
      '() => import("./locales/en").then((m) => m.localeMessages as unknown as LocaleCatalog)',
    );
  });

  it('switches the locale at once and shows the new catalog when it has loaded', () => {
    expect(provider).toContain('setLocaleState(next);');
    expect(provider).toContain('const contextValue = useMemo(() => ({ locale, setLocale })');
    expect(provider).toContain('locale={shown.locale}');
    expect(provider).toContain('messages={shown.messages}');
    expect(provider).toContain('document.documentElement.lang = shown.locale;');
  });

  it('leaves the default provider unchanged', () => {
    const plain =
      generateTranslationModule(sampleDefinitions).find((f) => f.path === 'i18n/provider.tsx')
        ?.content ?? '';
    expect(plain).toContain('import { messages } from "./messages"');
    expect(plain).not.toContain('initialMessages');
  });
});

describe('lazyLocales provider', () => {
  const multiLocaleDefs: TranslationDefinition[] = [
    {
      name: 'common',
      defaultLocale: 'en',
      locales: ['en', 'fr', 'de', 'he'],
      messages: {
        en: { 'nav.home': 'Home' },
        fr: { 'nav.home': 'Accueil' },
        de: { 'nav.home': 'Startseite' },
        he: { 'nav.home': 'בית' },
      },
    },
  ];

  const files = generateTranslationModule(multiLocaleDefs, { lazyLocales: true });
  const provider = files.find((f) => f.path === 'i18n/provider.tsx')?.content ?? '';

  it('is opt-in: splitLocaleBundles alone keeps the default provider, which renders any initialLocale', () => {
    const providerFor = (options: Parameters<typeof generateTranslationModule>[1]) =>
      generateTranslationModule(multiLocaleDefs, options).find(
        (f) => f.path === 'i18n/provider.tsx',
      )?.content;
    expect(providerFor({ splitLocaleBundles: true })).toBe(providerFor({}));
    expect(providerFor({ splitLocaleBundles: true })).toContain('from "./messages"');
  });

  it('statically imports only defaultLocale and dynamically imports non-default locales', () => {
    expect(provider).toContain('import { localeMessages as defaultMessages } from "./locales/en"');
    expect(provider).not.toMatch(/from "\.\/messages"/);
    expect(provider).not.toMatch(/^import .* from "\.\/locales\/fr"/m);
    expect(provider).not.toMatch(/^import .* from "\.\/locales\/de"/m);
    expect(provider).not.toMatch(/^import .* from "\.\/locales\/he"/m);
    expect(provider).toContain('"en": () => Promise.resolve(defaultMessages)');
    expect(provider).toContain(
      '"fr": () => import("./locales/fr").then((m) => m.localeMessages as unknown as LocaleCatalog)',
    );
    expect(provider).toContain(
      '"de": () => import("./locales/de").then((m) => m.localeMessages as unknown as LocaleCatalog)',
    );
    // Synchronous first paint using defaultMessages (no null flash).
    expect(provider).not.toContain('return null;');
    // Server messages.ts aggregator remains intact for request.ts and keys.ts.
    const aggregator = files.find((f) => f.path === 'i18n/messages.ts')?.content ?? '';
    expect(aggregator).toContain('from "./locales/en"');
    expect(aggregator).toContain('from "./locales/fr"');
    expect(aggregator).toContain('from "./locales/de"');
    expect(aggregator).toContain('from "./locales/he"');
  });

  it('type-checks generated lazyLocales files under strict TypeScript', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const ts = (await import('typescript')).default;

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plumbus-i18n-split-'));
    try {
      const stubs = [
        {
          path: 'stubs/next-intl.ts',
          content: [
            'import type { ReactNode } from "react";',
            'export type ICUArgs<T extends string, _C> = Record<string, never>;',
            'export function NextIntlClientProvider(_props: { locale: string; messages: unknown; timeZone: string; onError: unknown; getMessageFallback: unknown; children: ReactNode }): ReactNode { return null; }',
            'export function getMissingMessageFallback(): string { return ""; }',
            'export function onTranslationError(): void {}',
            'export function useCatalogTranslations(_ns: string): any { return () => ""; }',
            'export function useFormatter(): any { return {}; }',
          ].join('\n'),
        },
        {
          path: 'stubs/next-intl-server.ts',
          content:
            'export function getRequestConfig<R>(fn: (params: { requestLocale: Promise<string | undefined> }) => Promise<R>) { return fn; }\n',
        },
        {
          path: 'stubs/next-intl-pkg.d.ts',
          content: 'declare module "next-intl" { export interface AppConfig {} }\n',
        },
        {
          path: 'stubs/zod.ts',
          content:
            'export const z = { enum<T extends readonly [string, ...string[]]>(v: T) { return v; } };\n',
        },
      ];
      const all = [...files, ...stubs];
      for (const f of all) {
        fs.mkdirSync(path.dirname(path.join(dir, f.path)), { recursive: true });
        fs.writeFileSync(path.join(dir, f.path), f.content);
      }
      const program = ts.createProgram(
        all
          .filter((f) => f.path.endsWith('.ts') || f.path.endsWith('.tsx'))
          .map((f) => path.join(dir, f.path)),
        {
          strict: true,
          noUncheckedIndexedAccess: true,
          noEmit: true,
          jsx: ts.JsxEmit.ReactJSX,
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.ESNext,
          moduleResolution: ts.ModuleResolutionKind.Bundler,
          lib: ['lib.es2022.d.ts', 'lib.dom.d.ts'],
          baseUrl: dir,
          paths: {
            '@plumbus/ui/next-intl': ['stubs/next-intl.ts'],
            '@plumbus/ui/next-intl-server': ['stubs/next-intl-server.ts'],
            '@plumbus/core/zod': ['stubs/zod.ts'],
            'next-intl': ['stubs/next-intl-pkg.d.ts'],
          },
          typeRoots: [path.resolve('node_modules/@types')],
          types: ['react'],
          skipLibCheck: true,
        },
      );
      const diagnostics = ts
        .getPreEmitDiagnostics(program)
        .map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
      expect(diagnostics).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // Helper that executes the generated lazyLocales TranslationProvider with
  // controllable async locale chunk loaders to verify race guards & error recovery.
  async function mountGeneratedSplitProvider(opts: {
    loaders: Record<string, () => Promise<{ localeMessages: unknown }>>;
    initialLocale?: string;
    initialMessages?: Record<string, unknown>;
    storedLocale?: string | null;
  }) {
    const ts = (await import('typescript')).default;
    // Transpile provider.tsx and intercept dynamic `import("./locales/...")` with `__loadLocale`.
    const rewritten = provider.replace(/import\("\.\/locales\/([^"]+)"\)/g, '__loadLocale("$1")');
    const js = ts.transpileModule(rewritten, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.React,
      },
    }).outputText;

    const defaultCatalog = { common: { nav: { home: 'Home' } } };
    const docEl = { lang: '', dir: '' };
    const storage = new Map<string, string>();
    if (opts.storedLocale !== undefined && opts.storedLocale !== null) {
      storage.set('plumbus-ui-locale', opts.storedLocale);
    }

    const states: unknown[] = [];
    const refs: Array<{ current: unknown }> = [];
    const memos: Array<{ deps: unknown[]; value: unknown }> = [];
    const effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | undefined }> = [];
    let pendingEffects: Array<() => void> = [];
    let stateIdx = 0;
    let refIdx = 0;
    let memoIdx = 0;
    let effectIdx = 0;
    let lastContextValue: { locale: string; setLocale: (l: string) => void } | null = null;
    let lastIntlProps: { locale: string; messages: unknown } | null = null;

    const depsChanged = (prev: unknown[] | undefined, next: unknown[] | undefined) => {
      if (!prev || !next || prev.length !== next.length) return true;
      return prev.some((v, i) => !Object.is(v, next[i]));
    };

    const LocaleContextSymbol = Symbol('LocaleContext');
    const NextIntlSymbol = Symbol('NextIntlClientProvider');

    const React = {
      createElement(type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) {
        if (type === LocaleContextSymbol && props) {
          lastContextValue = props.value as { locale: string; setLocale: (l: string) => void };
        }
        if (type === NextIntlSymbol && props) {
          lastIntlProps = { locale: props.locale as string, messages: props.messages };
        }
        return { type, props, children };
      },
      createContext(defaultValue: unknown) {
        return { Provider: LocaleContextSymbol, _default: defaultValue };
      },
      useContext() {
        return lastContextValue;
      },
      useState<T>(init: T): [T, (v: T) => void] {
        const idx = stateIdx++;
        if (idx >= states.length) states.push(init);
        const setter = (next: T) => {
          states[idx] = next;
        };
        return [states[idx] as T, setter];
      },
      useRef<T>(init: T) {
        const idx = refIdx++;
        if (idx >= refs.length) refs.push({ current: init });
        return refs[idx] as { current: T };
      },
      useCallback<T>(fn: T, deps: unknown[]) {
        const idx = memoIdx++;
        const prev = memos[idx];
        if (!prev || depsChanged(prev.deps, deps)) {
          memos[idx] = { deps, value: fn };
        }
        return memos[idx]?.value as T;
      },
      useMemo<T>(factory: () => T, deps: unknown[]) {
        const idx = memoIdx++;
        const prev = memos[idx];
        if (!prev || depsChanged(prev.deps, deps)) {
          memos[idx] = { deps, value: factory() };
        }
        return memos[idx]?.value as T;
      },
      useEffect(fn: () => (() => void) | undefined, deps?: unknown[]) {
        const idx = effectIdx++;
        const prev = effects[idx];
        if (!prev || depsChanged(prev.deps, deps)) {
          pendingEffects.push(() => {
            if (prev?.cleanup) prev.cleanup();
            const cleanup = fn();
            effects[idx] = { deps, cleanup };
          });
        }
      },
    };

    const customRequire = (id: string) => {
      if (id === 'react') return React;
      if (id === '@plumbus/ui/next-intl') {
        return {
          NextIntlClientProvider: NextIntlSymbol,
          getMissingMessageFallback: () => '',
          onTranslationError: () => {},
        };
      }
      if (id === './locales/en') return { localeMessages: defaultCatalog };
      if (id === './config') {
        const allowed = new Set(['en', 'fr', 'de', 'he']);
        return {
          defaultLocale: 'en',
          isLocale: (v: string) => allowed.has(v),
          localeDir: (l: string) => (l === 'he' ? 'rtl' : 'ltr'),
        };
      }
      throw new Error(`Unexpected require: ${id}`);
    };

    const exports: Record<string, any> = {};
    const fakeDocument = { documentElement: docEl, cookie: '' };
    const fakeLocalStorage = {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => void storage.set(k, v),
    };
    const fakeLocation = { protocol: 'https:' };

    new Function(
      'exports',
      'require',
      'React',
      '__loadLocale',
      'document',
      'localStorage',
      'location',
      js,
    )(
      exports,
      customRequire,
      React,
      (loc: string) => {
        const loader = opts.loaders[loc];
        if (!loader) return Promise.reject(new Error(`No loader for ${loc}`));
        return loader();
      },
      fakeDocument,
      fakeLocalStorage,
      fakeLocation,
    );

    const render = () => {
      stateIdx = 0;
      refIdx = 0;
      memoIdx = 0;
      effectIdx = 0;
      pendingEffects = [];
      const tree = exports.TranslationProvider({
        children: 'child',
        initialLocale: opts.initialLocale,
        initialMessages: opts.initialMessages,
      });
      const toRun = pendingEffects;
      pendingEffects = [];
      for (const run of toRun) run();
      return tree;
    };

    const flush = async () => {
      await Promise.resolve();
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 0));
      render();
    };

    const unmount = () => {
      for (const e of effects) {
        if (e.cleanup) e.cleanup();
      }
    };

    const firstTree = render();
    return {
      firstTree,
      defaultCatalog,
      render,
      flush,
      unmount,
      getContext: () => {
        if (!lastContextValue) throw new Error('LocaleContext not rendered');
        return lastContextValue;
      },
      getIntl: () => {
        if (!lastIntlProps) throw new Error('NextIntlClientProvider not rendered');
        return lastIntlProps;
      },
      docEl,
    };
  }

  function deferred<T>() {
    let resolve!: (v: T) => void;
    let reject!: (e: Error) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  it('paints defaultLocale synchronously on mount with zero null flash', async () => {
    const app = await mountGeneratedSplitProvider({ loaders: {} });
    expect(app.firstTree).not.toBeNull();
    expect(app.getIntl().locale).toBe('en');
    expect(app.getIntl().messages).toEqual(app.defaultCatalog);
    expect(app.docEl).toEqual({ lang: 'en', dir: 'ltr' });
  });

  it('guards against out-of-order rapid locale switching (en -> fr -> de where fr resolves last)', async () => {
    const frDef = deferred<{ localeMessages: unknown }>();
    const deDef = deferred<{ localeMessages: unknown }>();
    const frCatalog = { common: { nav: { home: 'Accueil' } } };
    const deCatalog = { common: { nav: { home: 'Startseite' } } };

    const app = await mountGeneratedSplitProvider({
      loaders: {
        fr: () => frDef.promise,
        de: () => deDef.promise,
      },
    });

    // Rapid switch: en -> fr -> de (locale stays on last working catalog until chunk resolves)
    app.getContext().setLocale('fr');
    app.render();
    expect(app.getContext().locale).toBe('en');

    app.getContext().setLocale('de');
    app.render();
    expect(app.getContext().locale).toBe('en');

    // `de` resolves first
    deDef.resolve({ localeMessages: deCatalog });
    await app.flush();
    expect(app.getContext().locale).toBe('de');
    expect(app.getIntl().locale).toBe('de');
    expect(app.getIntl().messages).toEqual(deCatalog);
    expect(app.docEl.lang).toBe('de');

    // Stale `fr` resolves AFTER `de` — MUST NOT overwrite `de`!
    frDef.resolve({ localeMessages: frCatalog });
    await app.flush();
    expect(app.getContext().locale).toBe('de');
    expect(app.getIntl().locale).toBe('de');
    expect(app.getIntl().messages).toEqual(deCatalog);
    expect(app.docEl.lang).toBe('de');
  });

  it('keeps the last working locale on failed chunk import and retries on next switch', async () => {
    let frAttempts = 0;
    const frCatalog = { common: { nav: { home: 'Accueil' } } };
    const deCatalog = { common: { nav: { home: 'Startseite' } } };

    const app = await mountGeneratedSplitProvider({
      loaders: {
        de: () => Promise.resolve({ localeMessages: deCatalog }),
        fr: () => {
          frAttempts++;
          if (frAttempts === 1) return Promise.reject(new Error('ChunkLoadError: network drop'));
          return Promise.resolve({ localeMessages: frCatalog });
        },
      },
    });

    // Switch to `de` cleanly first
    app.getContext().setLocale('de');
    await app.flush();
    expect(app.getIntl().locale).toBe('de');

    // Switch to `fr` while offline — chunk fails -> keeps last working locale (`de`)
    app.getContext().setLocale('fr');
    await app.flush();
    expect(frAttempts).toBe(1);
    expect(app.getContext().locale).toBe('de');
    expect(app.getIntl().locale).toBe('de');
    expect(app.getIntl().messages).toEqual(deCatalog);
    expect(app.docEl.lang).toBe('de');

    // Retry switch to `fr` after network recovers — succeeds cleanly!
    app.getContext().setLocale('fr');
    await app.flush();
    expect(frAttempts).toBe(2);
    expect(app.getContext().locale).toBe('fr');
    expect(app.getIntl().locale).toBe('fr');
    expect(app.getIntl().messages).toEqual(frCatalog);
    expect(app.docEl.lang).toBe('fr');
  });

  it('ignores stale chunk rejection when a newer locale switch has already succeeded', async () => {
    const frDef = deferred<{ localeMessages: unknown }>();
    const deCatalog = { common: { nav: { home: 'Startseite' } } };

    const app = await mountGeneratedSplitProvider({
      loaders: {
        fr: () => frDef.promise,
        de: () => Promise.resolve({ localeMessages: deCatalog }),
      },
    });

    app.getContext().setLocale('fr');
    app.getContext().setLocale('de');
    await app.flush();
    expect(app.getIntl().locale).toBe('de');

    // Stale `fr` rejects after `de` succeeded — must NOT fall back to `en`!
    frDef.reject(new Error('stale chunk failed'));
    await app.flush();
    expect(app.getContext().locale).toBe('de');
    expect(app.getIntl().locale).toBe('de');
    expect(app.getIntl().messages).toEqual(deCatalog);
  });

  it('renders non-default initialLocale immediately when initialMessages is passed, and lazy-loads when omitted or overridden by storedLocale', async () => {
    const heCatalog = { common: { nav: { home: 'בית' } } };
    const frCatalog = { common: { nav: { home: 'Accueil' } } };
    let heLoads = 0;
    let frLoads = 0;

    // 1) Server-supplied initialLocale + initialMessages paints localized RTL on first render with 0 chunk loads
    const ssrApp = await mountGeneratedSplitProvider({
      initialLocale: 'he',
      initialMessages: heCatalog,
      loaders: {
        he: () => {
          heLoads++;
          return Promise.resolve({ localeMessages: heCatalog });
        },
      },
    });
    expect(ssrApp.getIntl().locale).toBe('he');
    expect(ssrApp.getIntl().messages).toEqual(heCatalog);
    expect(ssrApp.docEl).toEqual({ lang: 'he', dir: 'rtl' });
    await ssrApp.flush();
    expect(heLoads).toBe(0);

    // 2) Non-default initialLocale without initialMessages paints defaultLocale then loads the chunk on mount
    const clientApp = await mountGeneratedSplitProvider({
      initialLocale: 'he',
      loaders: {
        he: () => {
          heLoads++;
          return Promise.resolve({ localeMessages: heCatalog });
        },
      },
    });
    expect(clientApp.getIntl().locale).toBe('en');
    await clientApp.flush();
    expect(heLoads).toBe(1);
    expect(clientApp.getIntl().locale).toBe('he');
    expect(clientApp.getIntl().messages).toEqual(heCatalog);
    expect(clientApp.docEl).toEqual({ lang: 'he', dir: 'rtl' });

    // 3) Stored client locale overrides server initialLocale after hydration
    const storedApp = await mountGeneratedSplitProvider({
      initialLocale: 'he',
      initialMessages: heCatalog,
      storedLocale: 'fr',
      loaders: {
        fr: () => {
          frLoads++;
          return Promise.resolve({ localeMessages: frCatalog });
        },
      },
    });
    expect(storedApp.getIntl().locale).toBe('he');
    await storedApp.flush();
    expect(frLoads).toBe(1);
    expect(storedApp.getIntl().locale).toBe('fr');
    expect(storedApp.getIntl().messages).toEqual(frCatalog);
    expect(storedApp.docEl).toEqual({ lang: 'fr', dir: 'ltr' });
  });
});
