# Changelog

## 0.10.0-beta.13 — 2026-12-30 — lazy locales, opt-in query cache

Peer range unchanged. No migration; regenerate to pick it up.

- **Added (opt-in):** `lazyLocales` loads other languages when they are shown; `queryCacheTtlMs` keeps answers of `kind: 'query'` capabilities in the browser for a time. Every change, flow start and switch of account clears it, and an answer requested before or during a change is never kept.
- **Fixed:** `dedupeQueries` no longer shares requests during server rendering, where one user's answer could reach another.
- **Fixed:** simultaneous `refreshSession()` calls send one request, and a late answer never brings back a session that was signed out.
- **Changed:** GET requests no longer send `Content-Type`, which avoids some CORS preflights. The generated `components/AuthProvider.tsx` uses the one in `lib/auth`; an existing file is left alone.

## 0.10.0-beta.12 — 2026-12-27 — a re-read after a change is never answered from before it

Peer ranges unchanged. No migration; regenerate the client to pick it up.

- **`dedupeQueries`:** a change (action, job, upload or flow start) clears the shared in-flight queries when it is sent **and again when it has ended**, once its answer was read, refused or lost. Before, a query sent while the change was under way (a background refresh) could be answered from before it, and the re-read after the change joined that request and showed the old data until the next refresh.
- **Fix:** with `--split-client`, the client of an upload capability of `kind: 'query'` did not import the helpers it calls (`withIdempotencyKey`, `forgetSharedQueries`) and did not compile. It changes nothing, so it no longer forgets shared queries either. Its hook now takes the file (`mutate(input, { body })`) instead of running on mount without one, which did not compile.

## 0.10.0-beta.11 — 2026-12-14 — tree-shakeable i18n config and POST query dedupe

Peer ranges unchanged. Regenerate the client and i18n modules to pick it up. If any code imports `localeSchema` or `rtlLocaleSchema`, import them from `./i18n/schema/locale` instead of `./i18n` or `./i18n/config`.

- **Zero-Zod `i18n/config` & `i18n/index`:** stops re-exporting `localeSchema` / `rtlLocaleSchema` from `i18n/config.ts` and `i18n/index.ts`, and annotates `z.enum(...)` in `i18n/schema/locale.ts` with `/*#__PURE__*/`. Client routes importing `useTranslations` / `useLocale` / `isLocale` / `localeDir` no longer pull Zod into the browser bundle.
- **`dedupeQueries` for POST `kind: 'query'` capabilities:** gates in-flight query sharing and `forgetSharedQueries()` on `cap.kind === 'query'` instead of `method === 'GET'`. Read-only POST query capabilities now share concurrent identical calls via `sharedQuery` (keyed on method, URL, serialized input, and headers) and no longer invalidate in-flight sibling queries; only mutations (`action` / `job`) call `forgetSharedQueries()`.

## 0.10.0-beta.10 — 2026-12-14 — ref-counted AbortSignal query dedupe

Peer ranges unchanged. No migration; regenerate the client and hooks to pick it up.

- **`dedupeQueries` with `AbortSignal`:** concurrent identical GET calls that pass an `AbortSignal` now share one underlying fetch request via ref-counted cancellation. Aborting one caller rejects only that caller with `AbortError` while sibling callers still receive their cloned response; the underlying fetch aborts only when every attached caller has aborted. Generated query hooks with `dedupeQueries: true` now wire an `AbortController` safely on unmount.

## 0.10.0-beta.9 — 2026-12-14 — per-account query dedupe

Peer ranges unchanged. No migration; regenerate the client to pick it up.

- **`dedupeQueries`:** the generated client shares an in-flight GET only between calls with the same credentials (bearer token, or session CSRF token), and clears shared requests when they change, so an account switch never joins another account's request.

## 0.10.0-beta.8 — 2026-12-14 — main 0.9.3–0.9.4 merge

Peer ranges unchanged. No migration.

- **From main (0.9.3–0.9.4):** picks up auth/client generator and `next-intl` fallback fixes merged from `main`.
## 0.10.0-beta.7 — 2026-11-24 — uploads in the generated client

- A capability with a `streamedUploadInput` field (core 0.9.0-beta.17) gets a client function `fn(input, { body, contentType?, headers?, signal? })`: the file (`File`, `Blob`, `ArrayBuffer`, `Uint8Array`) is the request body, the other fields travel base64url-encoded in `x-plumbus-input` (never in the URL), and the input type leaves the upload field out. Its mutation hook takes the same second argument. Detected from schema metadata (`uploadFieldOf`), so a core without uploads is unaffected.
- **Fix:** split client modules (`--split-client`) import only the runtime helpers they call. A streamed-answer module imported `unwrapEnvelope` without using it, which failed a consumer compiled with `noUnusedLocals`.

## 0.10.0-beta.6 — 2026-11-23 — streamed answers in the generated client

- A capability declared with `output: streamedBodyOutput` (core 0.9.0-beta.16) gets a client function that returns the fetch `Response` unread (`<Name>Output = Response`): read it with `blob()`, `arrayBuffer()` or `body`, or hand it to a file save, without the bytes passing through JSON. A refused call still throws the usual error. Such a GET is never shared under `dedupeQueries`. Detected from the output schema's metadata (`isStreamedOutput`), so nothing changes for a core without streamed answers.

## 0.10.0-beta.5 — 2026-11-20 — split client and deduplicated queries (stable 0.9.1 merged)

Opt-in generator modes from main; output is unchanged unless they are turned on. Needs `@plumbus/core` 0.9.0-beta.13 for the `plumbus ui generate` flags.

- **`generateSplitClientFiles` / `generateSplitHooksFiles`** (`plumbus ui generate --split-client`): one module per endpoint and per hook behind the same `lib/client.ts` and `hooks/hooks.ts` entry points, with the per-endpoint folders marked side-effect free so a page bundles only what it calls. They cover the same surface as `generateClientModule` (`exposeAs: ['api']` capabilities, flows with an explicit `startPath`), and the split modules keep envelope unwrapping, idempotency keys, `keepalive` and `requestId` on errors; the barrel also exports `clientIdempotencyKey` and `plumbusRequestIdOf`. `importExtension: '.js'` for node16/nodenext targets.
- **`dedupeQueries`** (`--dedupe-queries`): concurrent identical GET calls share one request and each caller gets its own copy (`structuredClone`). A call with its own `AbortSignal` is never shared, and every state-changing call (and flow start) forgets in-flight GETs.
- **`serverMessages`** translation option: the active locale's catalog comes from the server layout (`initialMessages`); another locale loads only when the reader switches. `i18n/config.ts` no longer imports zod (`localeSchema` / `rtlLocaleSchema` move to the side-effect-free `i18n/schema/locale.ts`).

## 0.10.0-beta.4 — 2026-11-16 — `keepalive` on generated client calls

- **Generated client functions accept `keepalive?: boolean`** (`options` is now `{ headers?, signal?, keepalive? }`) and pass it to `fetch`, so a page that is closing (`pagehide`, `visibilitychange` to hidden) can still send one last write, such as saving a video position, through the same typed call. The request keeps everything an ordinary call sends: credentials and the CSRF header (session transport) or the bearer header, and the Idempotency-Key. Generated flow triggers accept `keepalive` too, and a generated mutation hook's `mutate(input, request?)` forwards `headers`, `signal` and `keepalive` to the client function. Browsers cap the bodies of all in-flight keepalive requests of a page at 64 KiB together, and refuse the request beyond that; keep these writes small. Additive: omit the option and nothing changes. Regenerate the client (`plumbus ui generate`).

## 0.10.0-beta.3 — 2026-11-09 — session auth by default, request id on generated client errors

- **Breaking: the generated auth transport defaults to `session`** (HttpOnly cookie + CSRF via `@plumbus/auth`) in `generateClientModule`, `generateAuthModule`, `generateNextjsTemplate` and `plumbus ui generate` / `ui nextjs`. Before, an omitted transport meant `bearer`, which keeps the token in `localStorage` where any XSS can read and replay it. Apps that use bearer tokens pass `--auth-transport bearer` (or `transport: 'bearer'` / `authTransport: 'bearer'`); the generator then warns once.
- **From main (stable 0.9.1):** `next` ^16.4.5 (the November 2026 Next.js security release: RCE, middleware bypass, SSRF, cache poisoning and cross-tenant cache disclosure; brings `sharp` 0.35.5).


- **Generated client errors carry `requestId`.** `PlumbusApiError` gains `requestId?: string`, and every generated capability function and flow trigger attaches it to the error it throws: the body's `error.requestId`, else the envelope's `meta.requestId`, else the `x-request-id` response header (helper `plumbusRequestIdOf`, emitted once per client module). Show it on a failure screen so a person can quote it to support. Servers send an id only when they opt in (`@plumbus/core` 0.9.0-beta.9+ `createServer({ requestIds: { expose: true } })`); otherwise the field stays `undefined` and nothing else changes. Regenerate the client (`plumbus ui generate`).

## 0.10.0-beta.2 — 2026-10-26

- **zod 4.** The client and form-hint generators read zod 4 schemas through a zod 3-shaped view of their definition, so the generated client and hooks are unchanged. Form hints become more exact: a `.refine()`d field keeps its type and limits (zod 3 reported it as `ZodEffects` with no validation), and a refined input object lists its fields. Core peer `>=0.9.0-beta.6 <0.10.0`.

## 0.10.0-beta.1 — 2026-10-25

- **`next` `^16.4.3`** (was `^16.2.1`): GHSA-2464-fhr4-w9xw, unauthenticated remote code execution in the image optimizer for SVG through `sharp` < 0.35.5; 16.4.1+ ships `sharp` 0.35.5. Until an app moves to this version, keep `images.dangerouslyAllowSVG` off.
- **`next-intl` `^4.9.2`** in dependencies and peers (dependency `^4.14.9`), for the next-intl / icu-minify advisories below 4.9.2. No code change.
- **Apps never declare the packages this one supplies** (`next`, `react`, `react-dom`, `@types/react`, `@types/react-dom`, `tailwindcss`, `@tailwindcss/postcss`, `typescript`). The Next.js template instructions said the opposite for standalone apps; a second declaration in the app keeps its own, older copy after a Plumbus upgrade (so the `next` fix above never reaches it) and can load two copies of Next or React. Under pnpm the app lists them in `publicHoistPattern` in `pnpm-workspace.yaml` (`instructions/nextjs-template.md`). **Action:** remove them from the frontend's `package.json`, add the hoist list, `pnpm install`, and check `pnpm why next` shows one version.
- **`plumbus.provides`** in this package's `package.json` names the packages it supplies; `plumbus ui deps` (core 0.9.0-beta.5) reads it to check an app.

## 0.10.0-beta.0 — 2026-10-14 — core 0.9 beta family

### Upgrade boundary

- Beta prerelease of the coordinated core 0.9 family (core 0.9.x, UI 0.10.x, MCP 0.8.x, voice 0.7.x, other add-ons 0.4.x), published under the branch-named npm dist-tag `plumbus-next`. npm `latest` stays on the 0.8 stabilization family (core 0.8.1, UI 0.9.0, MCP 0.7.0, voice 0.6.0, auth 0.3.1, other add-ons 0.3.0).
- The 0.8 numbers went to that stable family on `main`, so the beta line moved up one minor: 0.10.0-beta.0 follows 0.9.0-beta.1 and contains everything in the previous betas plus the stable changes merged from `main` (stable 0.9.0). Install the whole beta family together and follow the [0.9 upgrade notes](../../docs/upgrading-core-0.9.md) and the [stabilization upgrade guide](../../docs/upgrading-stabilization.md).
- Plumbus peers are now `@plumbus/core` `>=0.9.0-beta.0 <0.10.0`; they stay prerelease-inclusive until the family goes stable.

### From the earlier betas

- **Breaking:** `generateClientModule` and `generateHooksModule` emit HTTP wrappers only for `exposeAs: ['api']` capabilities and skip `eventHandler` (0.9.0-beta.0); generated flow clients require an explicit `FlowTriggerInput.startPath` and emit no phantom routes (0.9.0-beta.1). Neither change is in stable 0.9.0.

### From main

- **Vitest 5.0.4** test toolchain and the Node floor `^22.12.0 || ^24.0.0 || >=26.0.0` (was `>=20.6.0`), with package instructions and compatibility guidance refreshed for core 0.8 and agent wiring v21 (stable 0.9.0). The Browser Mode config uses the matching Playwright provider (`@vitest/browser-playwright` 5.0.4 replaces `@vitest/browser`).
- Runs on `@plumbus/core` 0.9.0-beta.0, which also carries the stable core 0.8.0 fixes (PLB-01..PLB-10: event delivery policy, Redis startup and claim/reclaim recovery, flow claim fencing, durable scheduler ticks and schedule definitions, retry deadlines and flow dead letters, durable job publication, configuration overrides and app config files) and core 0.8.1's background-loop fixes (scheduler poll, delayed-wake promoter).

## 0.9.2 — 2026-12-11

Performance and React lifecycle improvements for generated hooks and i18n. No breaking changes; peer ranges are unchanged.

### Fixed

- **Memoized `useCatalogTranslations()`.** Cached translator instances with `useMemo` to avoid re-creating closures on every render.
- **Generated client and auth hooks.** Added `AbortController` cancellation and `useCallback` stabilization to generated query/mutation hooks, identity-checked cleanup in `sharedQuery`, and shared `AuthProvider` + deduplicated `inFlightSessionLoad` in generated auth hooks.

## 0.9.1 — 2026-11-09

## 0.9.0 — Stabilization compatibility family

- Upgrade the framework test toolchain to **Vitest 5.0.4** and require Node 22.12+ on the 22.x line, Node 24.x, or Node 26+. Migrate the Browser Mode config to the matching Playwright provider.

Requires the coordinated core 0.8 family. Follow the [stabilization upgrade guide](../../docs/upgrading-stabilization.md) and the installed `node_modules/@plumbus/core/instructions/stabilization.md`; update installed Plumbus packages together.

- Update Plumbus peers to `@plumbus/core` `0.8.x`. This minor line makes the compatibility change an explicit upgrade.
- Refresh package instructions and compatibility guidance for core 0.8 and agent wiring v21. Runtime APIs in this add-on are unchanged.

## 0.9.0-beta.1 — 2026-09-20

### Fixed

- Generated flow clients require an explicit `FlowTriggerInput.startPath`. Automatic flow discovery emits no phantom HTTP routes; expose an authorized start capability and regenerate the client instead. Programmatic trigger descriptors without a served path are omitted.

## 0.9.0-beta.0 — 2026-09-11 — core 0.8 beta family

### Upgrade boundary

- Beta prerelease of the coordinated core 0.8 family (core 0.8.x, UI 0.9.x, MCP 0.7.x, voice 0.6.x, other add-ons 0.3.x), published under the branch-named npm dist-tag `plumbus-next` (`latest` stays on the 0.7 family). Previous caret ranges exclude it; install the whole family together and follow the [0.8 upgrade notes](../../docs/upgrading-core-0.9.md). Internal peers use prerelease-inclusive ranges (for example `>=0.8.0-beta.0 <0.9.0`) until the family goes stable.

### Breaking

- **`generateClientModule` and `generateHooksModule` skip capabilities that are not `exposeAs: ['api']`**, and skip `eventHandler` even when they are. Callers that pass a mixed registry get HTTP wrappers only for HTTP-exposed operations. Regenerate with `plumbus ui generate`.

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
