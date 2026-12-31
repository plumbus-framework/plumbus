# Changelog

## Unreleased

- Regenerated capability clients unwrap the response envelope once. Remove extra `.data` access used to work around the old behavior. Queued jobs can return an acceptance receipt.
- Session logout rejects failed requests and shares a single request between callers. The server must confirm logout with `loggedOut: true` or HTTP 204.
- Generated Next.js environment files omit `AUTH_SECRET` for both transports. Keep signing keys on the backend.

## 0.9.3 — 2026-12-30

### Added

- **Opt-in browser TTL query cache (`queryCacheTtlMs`).**
  - `generateClientModule` / `generateSplitClientFiles` accept opt-in `queryCacheTtlMs` (validated non-negative safe integer; default `0` disabled) for a 256-entry browser-only LRU GET cache that clones responses on store/read, keys entries by `[url, headers, getStoredToken()]`, bypasses SSR (`typeof window === "undefined"`) and `AbortSignal` calls, exports `clearQueryCache`, and invalidates both in-flight and cached queries on mutations, flow triggers (including failures), and auth transitions (`registerQueryCacheInvalidator` in `auth-generator.ts`).

### Changed

- **Opt-in lazy locale loading (`lazyLocales: true`).** `generateTranslationModule({ lazyLocales: true })` imports only `defaultLocale` synchronously in `TranslationProvider` and dynamically imports other locales when shown, keeping the last working catalog and saved preference if a chunk fails to load. It implies `splitLocaleBundles`. A Server Component layout that passes a non-default `initialLocale` must also pass `initialMessages={messages[locale]}`, or the first paint is in `defaultLocale`. `splitLocaleBundles` alone generates the same provider as before.
- **Unified Next.js `AuthProvider` delegation.** Generated `components/AuthProvider.tsx` now delegates to `AuthProvider` from `@/lib/auth` (with `useAuthContext()` backed by `useAuth()`), eliminating the duplicate auth context and extra session fetch. Existing apps with overwrite-protected `components/AuthProvider.tsx` adopt the unified provider via `--force` or a manual update.
- **Omit `Content-Type` on `GET`/`HEAD` requests.** Generated client fetch helpers only attach `Content-Type: application/json` to body-bearing methods (such as `POST`), avoiding unnecessary cross-origin CORS preflights on session-transport and unauthenticated `GET`s (bearer `Authorization` headers still trigger cross-origin preflights).

### Fixed

- **`dedupeQueries` no longer shares requests on the server.** Generated clients share concurrent identical GETs only in the browser; during server rendering each caller sends its own, so one user's response cannot reach another.
- **Same-token bearer `refreshSession()` coalescing and generation guards.** Concurrent bearer `refreshSession()` calls for the same stored token now coalesce into a single in-flight request, while monotonic generation counters and token-identity checks across bearer (`login`, `logout`, `setStoredToken`, `clearStoredToken`, `refreshSession`) and session (`loadSession`, `login`, `logout`, CSRF updates) transports prevent delayed responses from restoring logged-out credentials, stale CSRF tokens, or previous-user React auth state.

## 0.9.2 — 2026-12-11

Performance and React lifecycle improvements for generated hooks and i18n. No breaking changes; peer ranges are unchanged.

### Fixed

- **Memoized `useCatalogTranslations()`.** Cached translator instances with `useMemo` to avoid re-creating closures on every render.
- **Generated client and auth hooks.** Added `AbortController` cancellation and `useCallback` stabilization to generated query/mutation hooks, identity-checked cleanup in `sharedQuery`, and shared `AuthProvider` + deduplicated `inFlightSessionLoad` in generated auth hooks.

## 0.9.1 — 2026-11-09

- **Security release.** See [the 0.8.5 security upgrade notes](../../docs/upgrading-0.8.5-security.md) for every opt-in and warning.
- `next` ^16.4.5 (was ^16.2.1: RCE, middleware bypass, SSRF, cache poisoning and cross-tenant cache disclosure advisories; brings `sharp` 0.35.5) and `next-intl` ^4.9.2 (open redirect, prototype pollution).
- The bearer auth transport's warning and generated token module now say plainly that a token in `localStorage` can be read and replayed by any XSS, and point to `--auth-transport session`. The default is unchanged.
- New opt-in generator modes; existing output is unchanged unless they are turned on:
  - `generateSplitClientFiles` / `generateSplitHooksFiles`: one module per endpoint and per hook behind the same `lib/client.ts` and `hooks/hooks.ts` entry points, with the per-endpoint folders marked side-effect free. The single-file client puts every endpoint in one module, so every page loaded all of them; with the split, a page bundles only what it calls (in one Next.js app, 52 KB of client and 25 KB of hooks per page became 13–16 KB and 4–6 KB). Exported names are unchanged. `importExtension: ".js"` serves node16/nodenext targets.
  - `dedupeQueries`: concurrent identical GET calls share one request and each caller gets its own copy (`structuredClone`). A call with its own `AbortSignal` is never shared, and every POST (action, job, flow start) clears the shared requests first, so a GET after a change always reaches the server.
  - `serverMessages` translation option: a provider that takes the active locale's catalog from the server layout (`initialMessages`) and loads another locale only when the reader switches. The locale switches at once; its catalog follows when loaded.
  - `i18n/config.ts` no longer imports zod: `isLocale` and `localeDir` give the same answers without it, and `localeSchema` / `rtlLocaleSchema` are still exported, from a side-effect-free `i18n/schema/locale.ts`, so a page that only checks a locale doesn't bundle zod.

## 0.9.0 — Stabilization compatibility family

- Upgrade the framework test toolchain to **Vitest 5.0.4** and require Node 22.12+ on the 22.x line, Node 24.x, or Node 26+. Migrate the Browser Mode config to the matching Playwright provider.

Requires the coordinated core 0.8 family. Follow the [stabilization upgrade guide](../../docs/upgrading-stabilization.md) and the installed `node_modules/@plumbus/core/instructions/stabilization.md`; update installed Plumbus packages together.

- Update Plumbus peers to `@plumbus/core` `0.8.x`. This minor line makes the compatibility change an explicit upgrade.
- Refresh package instructions and compatibility guidance for core 0.8 and agent wiring v21. Runtime APIs in this add-on are unchanged.

## 0.8.1 — 2026-09-10

### Fixed

- Publish the corrected package README without the added “Release family” banner, using normal `latest` publication. Runtime behavior and peer dependencies are unchanged from 0.8.0.

## 0.8.0 — 2026-09-10

### Upgrade boundary

- This release is an explicit minor-line upgrade. Previous caret ranges exclude it; install the coordinated core 0.7.x family and follow the [migration checklist](../../docs/upgrading-security-release.md). Packages publish to npm’s default `latest` dist-tag.

### Agent instructions

- Updated packaged guidance for the security release and linked the core upgrade checklist. Refresh generated app instructions with `plumbus init --patch` (wiring v16).

### Changed

- Replace UI's direct core dependency with the required `@plumbus/core` `0.7.x` peer. This rejects new UI with an old application core instead of silently installing a second core inside UI. Install core and UI together; frontend APIs are unchanged.
- See [security release migration](../../docs/upgrading-security-release.md) for backend authentication and audit requirements.

## 0.7.3

### Fixed

- **Generated `useTranslations` returns a stable `t` identity** — the wrapper is memoized on the underlying next-intl translator so listing `t` in React effect dependency arrays no longer tears down and recreates intervals/timers on every render (which could silently freeze UI that polled or ticked via `t`-keyed effects). Regenerate `i18n/*` (`plumbus ui generate`) to pick up the fix.

### Changed

- **`ClientGeneratorConfig.authModuleImport` default is `./auth` (no `.js` suffix)** — suited to Next/Turbopack (`moduleResolution: "bundler"`). Targets using `node16`/`nodenext` (e.g. the browser-extension scaffold) must pass `authModuleImport: "./auth.js"` explicitly. See [docs/ui/ui-generation.md](../../docs/ui/ui-generation.md).

## 0.7.2

### Added

- **Auth transport** — `AuthHelperConfig.transport` (`session` | `bearer`) with session branch: credentialed `/auth/session`, in-memory CSRF, provider-picker login, no `localStorage`.
- **`ClientGeneratorConfig.authTransport`** — generated clients use `credentials: "include"` and `csrfHeaders()` for session transport; bearer clients merge `getAuthHeaders()`.
- **Next.js template session mode** — provider login page, `loadSession` in `AuthProvider`, no signup page when `authTransport: "session"`.
- **`__resetTransportWarningForTests`** — test helper for one-time deprecation warning when transport is omitted.
- **Auth documentation cross-links** — README ecosystem table and [docs/ui/ui-generation.md](../../docs/ui/ui-generation.md) section on adapting generated clients for `@plumbus/auth` cookie sessions + CSRF.

### Changed

- Omitted auth transport retains legacy bearer behavior and emits a deprecation warning (spec §22.3).
- CLI: `plumbus ui generate` and `plumbus ui nextjs` accept `--auth-transport session|bearer`.

## 0.7.1

### Fixed

- **Generated `i18n/messages.ts` is now assignable to the next-intl provider for multi-locale catalogs.** `generateMessagesCatalog` (and the split-locale `generateSplitMessagesAggregator`) froze the whole catalog with `as const`, which gave every locale a *divergent literal type* (`messages["en"].greeting` = `"Hello"`, `messages["he"].greeting` = `"שלום"` — different types). The generated `provider.tsx` / `request.ts` index it with a runtime locale (`messages[locale]`, `locale: Locale`), producing the union `messages["en"] | messages["he"]`, which is **not** assignable to `Messages` — the default-locale shape next-intl reads from `AppConfig`. Result: `NextIntlClientProvider`'s `messages` prop and `getRequestConfig`'s return both failed to typecheck (`TS2322: '…"Hello"… | …"שלום"…' is not assignable to 'DeepPartial<…"Hello"…>'`) for **any** project with ≥2 locales whose values differ (single-locale or identical-value catalogs were unaffected, which is how it slipped through). The catalog is now emitted as `const rawMessages = … as const` plus a per-locale→default-locale assertion (`export const messages = rawMessages as unknown as { [L in keyof typeof rawMessages]: (typeof rawMessages)[<defaultLocale>] }`), so every locale is typed as the default-locale shape and `messages[locale]` stays exactly `Messages`. The specific translated string *values* are never needed at the type level (keys come from `keyof`; ICU inference reads the default locale), so no type information is lost. **Runtime output is byte-identical** (`rawMessages` holds the same object); only the binding's type changes.

### Changed

- Regenerate `i18n/*` (`plumbus ui generate`) to pick up the corrected `messages.ts`. No app-code changes required; no runtime behavior change.

## 0.7.0

### Added

- **`TranslatedText` brand emit** — `generateTranslationModule` emits `i18n/translated-text.ts` (`TranslatedText` + emit-only `brandTranslatedText`). Generated `useTranslations` `t` / `markup` return `TranslatedText` via the brander; the type is re-exported from `i18n/index.ts`, the brander is not. `.rich` stays `ReactNode`. `AppConfig.Messages` / catalog leaves remain plain strings. Server `getTranslations` from `@plumbus/ui/next-intl-server` stays plain `string` (client wrapper only in 0.7.0).

### Changed

- After upgrading to 0.7.0, regenerate `i18n/*` (`plumbus ui generate`).
- Drop any hand-maintained `translated-text.ts` or post-generate rewrite that patched branding into generated output.
- Import `TranslatedText` from generated `i18n` for gated props (`label: TranslatedText`, etc.).

## 0.6.2

### Added

- **`generateTranslationModule` typed keys + AppConfig** — emits `i18n/keys.ts` (`Messages`, `Namespace`, `MessageKeyOf`, `I18nKey`) and `i18n/global.ts` (official `declare module "next-intl"` `AppConfig`) plus a catalog-typed `useTranslations` wrapper in `i18n/index.ts` so bad namespaces/keys fail at typecheck even when `next-intl` is nested under `@plumbus/ui`. Generated `request.ts` side-effect-imports `./global` so AppConfig is always in the TypeScript graph.
- **`@plumbus/ui/next-intl`** — re-exports `useFormatter` and `IntlErrorCode`; adds `getMissingMessageFallback` / `onTranslationError` for a visible `[missing: …]` sentinel (no throw / no blank). `next-intl` is also a **peerDependency** so AppConfig and the re-export resolve the same install.
- **`@plumbus/ui/next-intl-server`** — re-exports `getTranslations` and `getFormatter`.
- Generated provider and request config wire the missing-message fallback helpers; generated config uses a literal `defaultLocale` (`as const satisfies Locale`) so `Messages` is not a locale union. Namespaces must share one `defaultLocale` or generate throws.
- **`localeSchema` + Zod-backed `isLocale` / `localeDir`** — generated `i18n/config.ts` imports `z` from `@plumbus/core/zod`; `isLocale` wraps `safeParse`, `localeDir(locale)` returns `"rtl" | "ltr"`.
- **`MessageArgsOf` ICU param typing** — generated `useTranslations` requires the correct ICU values object per key (names + string/number/date types from the message string via `ICUArgs`). Explicit `TranslationsFor<N>` return type keeps per-key inference after `.rich` / `.markup` are attached. Rest args: no ICU fields → no second argument (`[]`); required fields → `[values]`; all-optional → `[values?]`.

## 0.6.1

### Packaging

- Include `CHANGELOG.md` in the published package `files` list.

## 0.6.0

### Added

- **`TranslationProvider` `initialLocale` prop** — pass a server-resolved locale so the correct locale and `dir`/`lang` render on first paint (no flash). Initial state comes from `initialLocale` (matching the server); a differing stored `localStorage` preference is still adopted after hydration and re-syncs the cookie, so a cleared or expired cookie never loses the user's choice.
- **Cookie locale persistence** — `setLocale` writes the active locale to both `localStorage` and a `plumbus-ui-locale` cookie (1-year max-age, `path=/`, `samesite=lax`, `secure` over HTTPS), so a Server Component root layout can read it.
- **`generateTranslationModule` `serverLocaleCookie` option** (CLI `--server-locale-cookie`) — opt-in request config that reads the `plumbus-ui-locale` cookie server-side after `requestLocale`.
- **Client generator: `ZodEffects` support** — capability inputs/outputs wrapped in `.refine`/`.superRefine` now generate their concrete object shape instead of `unknown`.

### Notes

- The **default** `i18n/request.ts` is unchanged from 0.5.x: it resolves locale from `requestLocale` only and stays statically renderable. `--server-locale-cookie` is opt-in because `cookies()` is a Next.js Dynamic API — it opts affected routes into dynamic rendering and is **not** compatible with `output: 'export'`. When enabled, the generated config reads the cookie only when `requestLocale` is unresolved, so URL-locale routes remain static.
- `ZodEffects` types are resolved by position. Refinements (`.refine`/`.superRefine`) unwrap to the inner shape in both positions. A `.transform()` emits its source shape for **input** (the wire carries the pre-transform value) and `unknown` for **output** (the post-transform type is a function return value Zod does not expose statically). `z.preprocess` is the mirror: `unknown` for input, inner shape for output.

## 0.5.1

### Added

- **`generateTranslationModule` split-locale mode** — optional `splitLocaleBundles` emits per-locale bundles under `i18n/locales/` plus a thin aggregator; default output remains a single `i18n/messages.ts`.
- **`TranslationGeneratorOptions`** — exported from `@plumbus/ui` for CLI and tooling.

## 0.5.0

### Documentation

- README ecosystem table updated for `@plumbus/core` **0.5.x** (workers/queues, canonical capability names).

## 0.4.2

### Documentation

- README ecosystem table lists `@plumbus/api` (partner external API add-on).

## 0.4.1

- Released with `@plumbus/core` 0.4.1 (browser-extension scaffolder era).
