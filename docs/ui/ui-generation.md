# UI Code Generation

The `@plumbus/ui` package generates frontend source code from Plumbus definitions. It exists to keep application frontends aligned with backend contracts without turning Plumbus into a visual UI framework.

Generated output is ordinary TypeScript, React, and Next.js source that the consuming application writes to disk, reviews, and imports. The exception is the i18n integration: generated translation files intentionally import `@plumbus/ui/next-intl` and `@plumbus/ui/next-intl-server`, which are thin re-export subpaths for `next-intl` APIs.

## Scope

The package covers the contract-sensitive parts of a Plumbus frontend: typed API clients, React hooks, flow trigger functions, frontend auth helpers, form hints, a starter Next.js App Router shell, and translation modules. These outputs are useful because they are derived from Plumbus definitions instead of being hand-written from memory.

The package does not generate a complete product UI, reusable visual components, TanStack Query hooks, a Next.js API proxy route, backend authorization enforcement, or per-capability pages as part of `generateNextjsTemplate`. It can generate minimal example capability pages through `generateCapabilityPage(capability)`, but those pages are scaffolding rather than product-ready UX.

Backend capability policies remain authoritative. Frontend guards help the interface show the right screens, but they do not secure the backend.

## Overview

```text
Plumbus definitions                         Generated frontend source
────────────────────                         ─────────────────────────
Capability contracts  ───────────────────▶   lib/client.ts
                                             hooks/hooks.ts

Flow inputs + explicit HTTP startPath ──▶   start{FlowName}(...)

Auth configuration   ────────────────────▶   lib/auth.ts

Capability input Zod schemas ────────────▶   lib/form-hints.ts

Next.js template config ─────────────────▶   app/, components/, lib/, hooks/

Translation definitions ─────────────────▶   i18n/messages.ts, config.ts, keys.ts,
                                             global.ts, request.ts, provider.tsx, index.ts
```

## Public API

The public generator API is exported from `packages/ui/src/index.ts`.

### Client and hook generators

```ts
import {
  capabilityClientFnName,
  flowTriggerFnName,
  generateCapabilityTypes,
  generateClientModule,
  generateErrorTypes,
  generateFlowTrigger,
  generateHooksModule,
  generateMutationHook,
  generateQueryHook,
  generateReactHook,
  generateTypedClient,
} from "@plumbus/ui";
```

### Auth generators

```ts
import {
  generateAuthFunctions,
  generateAuthModule,
  generateAuthTypes,
  generateRouteGuard,
  generateTenantContext,
  generateTokenUtils,
  generateUseAuthHook,
  generateUseCurrentUserHook,
} from "@plumbus/ui";
```

### Form generators

```ts
import {
  extractFieldHint,
  extractFormHints,
  generateFormHintsCode,
  generateFormHintsModule,
} from "@plumbus/ui";
```

### Next.js template generators

```ts
import {
  generateAuthProvider,
  generateCapabilityPage,
  generateEnvLocal,
  generateErrorBoundary,
  generateGlobalsCss,
  generateHomePage,
  generateLayout,
  generateLoadingComponent,
  generateLoginPage,
  generateNextjsTemplate,
  generatePackageJson,
  generatePlaceholderFiles,
  generatePostcssConfig,
  generateProxy,
  generateSignupPage,
  generateTsConfig,
} from "@plumbus/ui";
```

### Translation generator

```ts
import { generateTranslationModule } from "@plumbus/ui";
```

### Type exports

```ts
import type {
  AuthHelperConfig,
  ClientGeneratorConfig,
  FlowTriggerInput,
  FormFieldHint,
  FormFieldType,
  FormHints,
  FormValidation,
  GeneratedFile,
  GeneratedTranslationFile,
  NextjsTemplateConfig,
  TranslationGeneratorOptions,
} from "@plumbus/ui";
```

## Client module generation

Use `generateClientModule` when an application needs a single frontend client file for capabilities and flow triggers.

```ts
import { generateClientModule } from "@plumbus/ui";

const source = generateClientModule(capabilities, flows, {
  baseUrl: "",
  includeJsDoc: true,
});
```

```ts
function generateClientModule(
  capabilities: CapabilityContract[],
  flows: FlowTriggerInput[],
  config?: ClientGeneratorConfig,
): string;
```

The generated client file starts with shared Plumbus API error helpers, then emits `{PascalName}Input` and `{PascalName}Output` aliases for each HTTP-exposed capability (`exposeAs: ['api']`; event handlers are omitted). After the types, it emits one fetch function per those capabilities and one trigger function per flow descriptor that declares `startPath`. Discovered flows without an HTTP start path emit neither a trigger function nor a flow-input alias. Capabilities without `exposeAs: ['api']` are not given fetch wrappers.

For a query capability named `getUser` in domain `users`, the generated client function is named `getUser` and sends a `GET` request to `/api/users/get-user`. Inputs are serialized through `URLSearchParams`. Action and job capabilities use `POST` and send `JSON.stringify(input)` in the request body.

Generated fetch helpers omit `Content-Type` on `GET` and `HEAD` requests and keep `Content-Type: application/json` on body-bearing requests such as `POST`. Omitting `Content-Type` on `GET`/`HEAD` avoids unnecessary cross-origin CORS preflights for session-transport and unauthenticated requests; note that bearer-transport requests still include `Authorization: Bearer ...`, which is not a CORS-safelisted header and still triggers cross-origin preflights.

Each generated client function accepts optional request headers, an abort signal and `keepalive`:

```ts
await getUser(
  { userId: "u-1" },
  {
    headers: { Authorization: "Bearer token" },
    signal: abortController.signal,
  },
);
```

`keepalive: true` (`@plumbus/ui` 0.10.0-beta.4+) lets the request outlive the page, for one last small write from a `pagehide` or `visibilitychange`-to-hidden listener. It goes through the same generated function, so it keeps the credentials, CSRF or bearer header and `Idempotency-Key` that `navigator.sendBeacon` cannot send. Browsers cap the bodies of all in-flight keepalive requests from a page at 64 KiB together and refuse the request beyond that. Flow triggers accept `keepalive` too, and a generated mutation hook's `mutate(input, request?)` forwards these options.

A non-2xx answer throws an `Error` carrying `status`, `code`, `metadata` and `requestId` (`PlumbusApiError`). `requestId` is the server's id for the failed request (`error.requestId`, else the envelope's `meta.requestId`, else the `x-request-id` header; `undefined` from a server that sends none — core sends one only under `requestIds: { expose: true }`). Show it on a failure screen so the person can quote it to support; the server's log and audit trail carry the same id (see [Request ids](../security/security-model.md#request-ids)).

Flow trigger generation is intentionally narrow. A flow descriptor with an explicit `startPath` produces a function named `start{PascalFlowName}` that posts to that path and returns `{ executionId: string; status: string }`. For example, `{ name: "refund", startPath: "/api/billing/request-refund" }` targets a route the host actually serves. Definitions discovered by `plumbus ui generate` do not imply HTTP exposure: flows are started through an API-exposed capability using `ctx.flows.start`, and its ordinary typed capability client is the supported entry point. The generator no longer invents `/api/{domain}/{flow}/start` routes. Existing consumers should regenerate their clients; programmatic users of `generateFlowTrigger` must supply a served path (the function returns an empty string otherwise). The package does not yet generate flow-status polling, timelines, approvals, wait/resume controls, or retry controls.

### Auth module specifier

The generated client imports its auth helpers from `authModuleImport`, which defaults to
`./auth` — an extensionless specifier suited to the Next.js template, whose `tsconfig.json`
uses `moduleResolution: "bundler"`.

Do not add a `.js` suffix for Next.js targets. Turbopack does not implement webpack's
`resolve.extensionAlias` ([vercel/next.js#82945](https://github.com/vercel/next.js/issues/82945)),
so `./auth.js` never resolves against `auth.ts` and the app fails to build with
`Module not found: Can't resolve './auth.js'`. Next.js 16 uses Turbopack by default.

Targets compiled with `node16`/`nodenext` resolution require the explicit extension instead,
because TypeScript rejects extensionless relative imports there (`TS2835`). The
browser-extension scaffold is such a target and passes it explicitly:

```ts
generateClientModule(capabilities, flows, {
  baseUrl: apiBaseUrl,
  authModuleImport: "./auth.js",
});
```

## React hook generation

Use `generateHooksModule` to generate hooks that call the generated client module.

```ts
import { generateHooksModule } from "@plumbus/ui";

const source = generateHooksModule(capabilities, {
  toastImport: "sonner",
});
```

```ts
function generateHooksModule(
  capabilities: CapabilityContract[],
  config?: ClientGeneratorConfig,
): string;
```

Query hooks fetch automatically when mounted and when `JSON.stringify(input)` changes:

```tsx
const { data, loading, error } = useGetUser({ userId: "u-1" });
```

Mutation hooks are manual and expose a `mutate` function:

```tsx
const { mutate, data, loading, error, reset } = useCreateUser();
await mutate({ name: "Alice" });
```

These hooks are deliberately small. They manage local state with `useState` and `useEffect`, call `options.onError(error)` when provided, and otherwise call `toast.error(error.message)`. Applications that need caching, retries, invalidation, pagination, or request deduplication should wrap the generated clients with a data-fetching layer such as TanStack Query instead of expecting those concerns from this generator.

The one exception is opt-in in-flight sharing (`dedupeQueries: true`, `--dedupe-queries`): concurrent identical `kind: 'query'` calls — both GET and POST-with-body (including callers that pass an `AbortSignal`) — share one request and each caller gets its own copy, while only mutations (`action` / `job`, uploads and flow triggers) clear in-flight shared queries: when they are sent, and again when they have ended (the answer read, refused or lost), so a re-read after a change never joins a query sent before it ended. A streamed answer counts as ended when the function returns its `Response`, unread. Aborting one caller rejects only that caller; the underlying fetch aborts only when every attached caller aborts. Sharing is partitioned by the caller's credentials — the bearer `Authorization` header from `getAuthHeaders()`, or with session transport the session-bound CSRF token that `loadSession()` sets — and a change of credentials drops every running request from the share. A call made after an account switch therefore sends its own request instead of receiving the previous account's response. With session transport the partition follows the CSRF token, so call `loadSession()` (or `logout()`) when the signed-in account changes, as the generated `useAuth` hook does.

## Auth generation

Use `generateAuthModule` to generate frontend session helpers.

```ts
import { generateAuthModule } from "@plumbus/ui";

const source = generateAuthModule({
  provider: "jwt",
  tokenKey: "plumbus_auth_token",
  loginEndpoint: "/api/auth/login",
  logoutEndpoint: "/api/auth/logout",
  refreshEndpoint: "/api/auth/refresh",
  multiTenant: false,
});
```

```ts
function generateAuthModule(config?: AuthHelperConfig): string;
```

The generated module contains auth types, token utilities, login/logout/session-refresh functions, `getAuthHeaders()`, `AuthProvider`, `useAuth()`, `useCurrentUser()`, a client-side `RouteGuard`, and tenant helpers when `multiTenant: true`.

Concurrent `refreshSession()` calls on bearer transport coalesce into a single in-flight request only when the stored token and auth generation match. Monotonic generation guards (and token-identity checks on bearer transport) invalidate in-flight refresh and session loads across `login()`, `logout()`, and token writes/clears so a delayed response never restores a logged-out user, stale CSRF token, or previous user's credentials or React auth state. When the hook's `refreshSession()` action rejects, it clears `isLoading`, sets `error`, preserves the existing `user`, and rethrows.

The `provider` field is part of the config shape, but the current generator does not branch on provider type. Endpoint configuration, token key configuration, and the `multiTenant` flag are the parts that change generated behavior.

### Auth transport (`session` vs `bearer`)

`plumbus ui generate` and `plumbus ui nextjs` accept **`--auth-transport session|bearer`**. Invalid values are rejected at CLI time.

| Transport | Generated behavior |
|---|---|
| `session` (default since `@plumbus/ui` 0.10.0-beta.3) | `credentials: 'include'`, in-memory CSRF from `GET /auth/session`, no `AUTH_SECRET` in `.env.local` |
| `bearer` | `localStorage` token storage, `Authorization: Bearer` headers |

Use **`session`** when the backend wires `@plumbus/auth`. Use **`bearer`** only for JWT/OIDC adapter apps or service-style clients, and pass `--auth-transport bearer` explicitly: before 0.10.0-beta.3 an omitted transport meant `bearer`.

### Security posture

With `--auth-transport bearer`, the generated auth module stores bearer tokens in `localStorage`. Tokens there are readable by JavaScript: any XSS in the app can read the token and replay it from elsewhere until it expires, so the generator warns when bearer is chosen. The default `session` transport keeps the credential in an HttpOnly cookie instead. Bearer tokens are also not available to Next.js proxy/middleware. `RouteGuard` is therefore a view-level UX helper only.

Applications must continue to enforce authorization in backend Plumbus capabilities and policies. Production applications that require server-readable sessions should replace or adapt the generated token storage with an HttpOnly cookie or another server-side session mechanism.

### Cookie sessions with `@plumbus/auth`

When the backend uses **`@plumbus/auth`**, browser clients should **not** use the generated localStorage bearer flow; the default `session` transport generates the following:

1. Redirect users to `/auth/login` (or `/auth/login/:provider`).
2. Load identity from **`GET /auth/session`** with `credentials: 'include'`.
3. Send **`X-CSRF-Token`** on mutating API calls alongside the session cookie.

Generated `lib/client.ts` fetch wrappers already use `credentials: 'include'` and CSRF headers with the session transport.

See [docs/auth/sessions-and-csrf.md](../auth/sessions-and-csrf.md) and [docs/auth/migration.md](../auth/migration.md).

## Form hint generation

Use form hint generators to extract UI metadata from capability input schemas.

```ts
import { extractFormHints, generateFormHintsModule } from "@plumbus/ui";

const hints = extractFormHints(createUserCapability);
const source = generateFormHintsModule(capabilities);
```

`extractFormHints(capability)` reads `capability.input`. When the input is a Zod object schema, the generator emits one `FormFieldHint` per object field. If the input is not a Zod object schema, the returned `fields` array is empty.

The generator is intentionally metadata-oriented. It suggests field labels, field types, enum options, defaults, descriptions, and validation hints; it does not produce final form UI and it does not read entity definitions.

```ts
interface FormHints {
  capabilityName: string;
  kind: string;
  fields: FormFieldHint[];
}

interface FormFieldHint {
  name: string;
  label: string;
  fieldType: "text" | "number" | "boolean" | "select" | "textarea" | "date" | "hidden";
  required: boolean;
  defaultValue?: unknown;
  zodType: string;
  options?: string[];
  validation: FormValidation;
  description?: string;
}
```

The implementation unwraps optional, nullable, and defaulted Zod wrappers; maps common Zod types to form field types; extracts enum options; and reads validation hints such as min/max, minLength/maxLength, regex, email, and URL checks.

## Next.js template generation

Use `generateNextjsTemplate` for a starter Next.js App Router shell.

```ts
import { generateNextjsTemplate } from "@plumbus/ui";

const files = generateNextjsTemplate({
  appName: "My App",
  auth: true,
  apiBaseUrl: "https://api.example.com",
});
```

`apiBaseUrl` is required (CLI: `--api-base-url`, or `NEXT_PUBLIC_API_BASE_URL` / `API_BASE_URL`). No default API port is assumed.

```ts
function generateNextjsTemplate(
  config: NextjsTemplateConfig,
  _capabilities?: CapabilityContract[],
): GeneratedFile[];
```

The `_capabilities` parameter exists in the function signature but is ignored by the implementation. Passing capabilities to `generateNextjsTemplate` does not cause capability pages to be emitted.

Generated structure:

```text
package.json
postcss.config.mjs
tsconfig.json
.env.local
proxy.ts
app/
  globals.css
  layout.tsx
  page.tsx
  loading.tsx
  error.tsx
  login/page.tsx      # when auth !== false
  signup/page.tsx     # when auth !== false
components/
  AuthProvider.tsx    # when auth !== false
hooks/
  .gitkeep
lib/
  .gitkeep
```

The generated `package.json` contains scripts and empty `dependencies` / `devDependencies` objects. Dependency installation is the responsibility of the consuming app, workspace, or CLI wrapper.

When `auth !== false`, `components/AuthProvider.tsx` delegates to the unified `AuthProvider` from `@/lib/auth` (and exposes `useAuthContext()` backed by `useAuth()`), so `useAuth()`, `useCurrentUser()`, `useTenant()`, `RouteGuard`, and `useAuthContext()` share one React context and session fetch. Existing apps whose `components/AuthProvider.tsx` is protected from overwrite can adopt the unified provider by regenerating with `--force` or updating the wrapper manually.

`generateCapabilityPage(capability)` exists as a separate helper. It returns a single `GeneratedFile` for `app/{kebab-capability-name}/page.tsx`. Query pages call the corresponding generated query hook with `{}`. Action/job pages render a minimal form and call the corresponding mutation hook. These pages are best treated as examples or starting points.

## Translation generation

Use `generateTranslationModule` to generate `next-intl`-oriented i18n source files.

```ts
import { generateTranslationModule } from "@plumbus/ui";

const files = generateTranslationModule(definitions, {
  splitLocaleBundles: false,
  serverLocaleCookie: false,
});
```

```ts
function generateTranslationModule(
  definitions: TranslationDefinition[],
  options?: TranslationGeneratorOptions,
): GeneratedTranslationFile[];
```

If no definitions are provided, the function returns an empty array.

Default output:

```text
i18n/messages.ts
i18n/config.ts
i18n/keys.ts
i18n/translated-text.ts
i18n/global.ts
i18n/request.ts
i18n/provider.tsx
i18n/index.ts
```

With `splitLocaleBundles: true`, the generator also emits one bundle per locale and makes `i18n/messages.ts` aggregate those bundles. `lazyLocales: true` does the same and generates a `TranslationProvider` that imports only `defaultLocale` synchronously and loads other locale chunks on demand (pass `initialMessages={messages[locale]}` alongside `initialLocale` for localized SSR first paint):

```text
i18n/locales/{locale}.ts
i18n/messages.ts
i18n/config.ts
i18n/keys.ts
i18n/translated-text.ts
i18n/global.ts
i18n/request.ts
i18n/provider.tsx
i18n/index.ts
```

For client generation, `generateClientModule` / `generateSplitClientFiles` also accept `dedupeQueries: true` and `queryCacheTtlMs` (non-negative safe integer in milliseconds; default `0` disabled) to share and cache answers in the browser (never during server rendering). The cache holds at most 256 answers of `kind: 'query'` capabilities, GET and POST alike, copies them when stored and read, keeps them per credentials, and works for calls with an `AbortSignal` too. Every mutation, flow start and change of credentials clears it, and an answer requested before or during a change is never kept. `clearQueryCache()` is exported only with `queryCacheTtlMs`.

Dotted message keys are expanded into nested message objects because `next-intl` resolves nested paths. The generated provider persists the selected locale, updates `document.documentElement.lang`, and sets `document.documentElement.dir` to `rtl` for known RTL locales such as `ar`, `he`, `fa`, `ur`, `ps`, `sd`, and `yi`. Generated `i18n/index.ts` exports a catalog-typed `useTranslations` wrapper (prefer it over importing hooks from `@plumbus/ui/next-intl` directly). `t` / `markup` return branded `TranslatedText` (re-exported as a type from `i18n/index.ts`); the emit-only `brandTranslatedText` helper lives in `i18n/translated-text.ts` and is not part of the public app API. Catalog `Messages` / `AppConfig` stay plain nested strings — branding is on resolver returns only. Generated `request.ts` side-effect-imports `./global` so the `AppConfig` augmentation is always in the TypeScript graph. All namespaces must share the same `defaultLocale` or the generator throws.

`serverLocaleCookie: true` makes the generated request config read the `plumbus-ui-locale` cookie server-side after `requestLocale`. This uses a Next.js Dynamic API, opts routes into dynamic rendering, and is not suitable for static export.

Generated translation files intentionally depend on the package's `@plumbus/ui/next-intl` and `@plumbus/ui/next-intl-server` subpaths.

## CLI integration

This package exposes generator functions. A CLI wrapper may call those functions and write the returned source strings or `GeneratedFile[]` outputs into a frontend project.

When documenting CLI behavior, keep CLI-specific claims in the CLI documentation and keep this page focused on the generator API. Typical generated destinations are:

```text
frontend/lib/client.ts
frontend/hooks/hooks.ts
frontend/lib/auth.ts
frontend/lib/form-hints.ts
frontend/i18n/*
```

Contract-derived files such as `lib/client.ts`, `hooks/hooks.ts`, `lib/auth.ts`, `lib/form-hints.ts`, and `i18n/*` should be treated as generated output and regenerated rather than edited manually. Application-specific pages, components, layouts, and styles remain ordinary frontend code owned by the app.
