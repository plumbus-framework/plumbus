# Plumbus Framework — Development Instructions

> These instructions are for **developing the Plumbus framework itself**, not for building applications with Plumbus.
> For detailed architecture and SDK docs, read files under `docs/`.

## ⛔ CRITICAL — NO GIT, NO BRANCHES, NO COMMITS (ABSOLUTE)

**Precedence (scoped to git):** if any other instruction or default agent behavior would lead you to run a state-changing git command, *this* rule wins and you must not. This is a precedence rule for git only — it does **not** override, relax, or excuse any other instruction in this file (linting, tests, doc sync, conventions all still fully apply).

- **Read-only git inspection is allowed** without asking: `git status`, `git diff`, `git log`, `git show`, `git branch --list`, `git remote -v`, and similar commands that only read and never mutate state.
- **NEVER**, under any circumstance, create a branch, commit, push, merge, rebase, tag, reset, restore, checkout, stash, cherry-pick, or otherwise **write to or mutate** any git repository — local or remote, here or anywhere else — **without explicit, per-command approval from the user first.** Ask, wait for an explicit "yes," then run only the one command approved.
- "Explicit approval" means the user, in this conversation, tells you to run that specific write command. Prior approval, a green test run, a finished task, or an implied next step is **NOT** approval.
- This applies to every tool and channel: the Bash tool, scripts, `gh`, hooks, aliases, or any wrapper that would invoke a state-changing git operation underneath.
- If a task seems to require a git write (committing a fix, opening a PR, branching for safety), **STOP and ask.** Do the non-git work, then report what git step you would take and wait for the user to either run it themselves or explicitly approve it.

## What Is Plumbus

Plumbus is an AI-native, contract-driven TypeScript application framework. Users define applications through six primitives — Capabilities, Entities, Events, Flows, Prompts, and Translations — using `define*()` functions. The framework provides an execution runtime, CLI tooling, code generation, and a full testing harness.

## Commands

All commands run from the **repo root**. Monorepo managed by pnpm 10.32.0 + Turborepo 2.9.

| Task | Command |
|------|---------|
| Install deps | `pnpm install` |
| Build all | `pnpm build` |
| Test all | `pnpm test` |
| Typecheck | `pnpm typecheck` |
| Lint | `pnpm lint` |
| Format | `pnpm format` |
| Format (check) | `pnpm format:check` |
| Dev (watch) | `pnpm dev` |
| Test single file | `cd packages/plumbus-core && npx vitest run src/<module>/__tests__/<name>.test.ts` |
| Browser tests | `cd packages/plumbus-core && pnpm test:browser` |
| Translation status | `plumbus translation status` |
| App-vocabulary gate | `pnpm check:no-app-vocabulary` (fixtures: `pnpm check:no-app-vocabulary:test`) — framework source must use generic vocabulary; see `docs/security/security-model.md` |

Framework `pnpm test` defaults to two package tasks and two Vitest workers per
package; Laya uses one worker with serial files. Live Laya inference is opt-in;
one-off smoke runs stop servers they start. See `docs/testing/testing-guide.md`.

## Consumer App Dependency Policy

The framework provides these packages to consumer apps. Consumers must **never** add them to their own `package.json`:

### From `@plumbus/core`

| Package | Consumer imports from | Provided by |
|---------|----------------------|-------------|
| zod | `@plumbus/core/zod` | `dependencies` |
| vitest | `vitest` (at runtime) | `dependencies` |
| vite | used by `plumbus test` | `dependencies` |
| vitest config | `@plumbus/core/vitest` | `dependencies` |
| playwright | `@plumbus/core/testing` | `dependencies` |
| cron-parser | framework-owned parser for scheduled flows; consumers do not install it | `dependencies` |
| drizzle-kit | used by `plumbus migrate` | `dependencies` |

### Optional add-on: `@plumbus/mcp`

`@plumbus/mcp` is an **optional peer dependency** of `@plumbus/core` (version-locked `0.8.x` in this beta family; `0.7.x` in the stable 0.8 family). Apps that want to serve capabilities to AI agents install it explicitly:

```
pnpm add @plumbus/mcp
```

Apps that don't use MCP never install it. `plumbus mcp serve` prints an install hint when the package is missing. `plumbus generate` (which emits the MCP manifest + skill files) does **not** require `@plumbus/mcp`.

### Optional add-on: `@plumbus/api`

`@plumbus/api` is the partner-grade external API contract layer (manifest validation, OpenAPI export, docs generation, test intent, compatibility diff). It is an optional peer dependency of `@plumbus/core` (version-locked `0.4.x` in this beta family; `0.3.x` in the stable 0.8 family). Apps that want a documented partner-facing API install it explicitly:

```
pnpm add @plumbus/api
```

Then expose capabilities with `exposeAs: ['api']`, optionally maintain an `api.yaml` manifest, and call `registerApiRoutes()` from app bootstrap. `plumbus api validate` prints an install hint when the package is missing.

### Optional add-on: `@plumbus/ai-bedrock`

`@plumbus/ai-bedrock` is an **optional peer dependency** of `@plumbus/core` (version-locked `0.4.x`; peer `@plumbus/core` `>=0.9.0-beta.0 <0.10.0`; **runtime floor ≥ 0.7.0**; prompt caching through `ctx.ai` is included in this beta family and needs core ≥ 0.7.9 on older stable lines). Apps that want Amazon Bedrock chat/embeddings install it explicitly:

```
pnpm add @plumbus/ai-bedrock
```

Then set `AI_BEDROCK_REGION` (and optionally `AI_BEDROCK_PRICING_FILE` for containers) or call `createBedrockAdapter()` and register it under `createAIService({ providers: { bedrock } })`. `createProviderAdapter('bedrock')` prints an install hint when the package is missing.

Auth is IAM / IRSA / the AWS default credential chain (the SDK may also honor `AWS_BEARER_TOKEN_BEDROCK`). Cost USD comes from AWS Price List rates (auto-download or a mounted normalized JSON) — Bedrock responses return token usage only. Guide: `docs/ai/bedrock.md`. Price List URLs, curl, normalize, and ConfigMap: `packages/ai-bedrock/instructions/pricing.md` (in apps: `node_modules/@plumbus/ai-bedrock/instructions/pricing.md`).

### Optional add-ons: typed decision providers

`@plumbus/ai-decision-typesafe` (Jev), `@plumbus/ai-decision-laya` (self-hosted Laya), and
`@plumbus/ai-decision-openai` (OpenAI Decisions API, `gpt-6-luna`) share
`@plumbus/ai-decision` for typed choices, scores, probabilities, validation and
HTTP transport. The beta-family decision packages are on `0.4.x` and peer on core
`>=0.9.0-beta.0 <0.10.0` (stable 0.8 family: `0.3.x`, peer core `0.8.x`).
Install only the provider you need; the shared package is a dependency:

```
pnpm add @plumbus/ai-decision-typesafe   # TypeSafe/Jev
pnpm add @plumbus/ai-decision-laya       # self-hosted Laya
pnpm add @plumbus/ai-decision-openai     # OpenAI Decisions API (public beta)
```

Laya ships a separate Python reference service; Python/model dependencies are not
installed by pnpm. Register the OpenAI adapter under a decision key such as
`openai-decisions`, distinct from the `openai` text provider. Core re-validates its
answers with the `@plumbus/ai-decision` copy core loads. The beta family shares
`~0.4.0-beta.0`; stable core 0.8 and the 0.3 provider packages depend on `~0.3.0`.
Both include OpenAI rounding support introduced in 0.2.3.
Historical core 0.7 compatibility is documented in `docs/upgrading-classification.md`.

Core 0.7.3+ provides `ctx.ai.decide()` with cost recording, identity, validation,
security, budgets, and flow cancellation. `defineDecision` and `DecisionRegistry`
live in `@plumbus/ai-decision` 0.2.1+. Export explicit `decisions` registration
from `app/server.ts`; CLI startup discovers `app/decisions/` for API and workers.
Core depends on the shared contract package; vendor adapters remain optional.
Core **0.7.4+** also routes `ctx.ai.classify({ text, labels, provider, model, threshold })`
to generative or decision models. Start with
`packages/plumbus-core/instructions/ai-classification.md` for provider registration,
model defaults, and multi-label thresholds. Generated agent wiring **v21** makes `AGENTS.md` canonical and `CLAUDE.md` an import. It retains the deployment/stabilization references and inline recipe embedding introduced in v20. Wiring **v17** links
this recipe and the TypeSafe/Laya indexes; **v19** (core 0.7.9) adds the OpenAI
Decisions index; this beta family includes v21. Refresh consumer apps with `plumbus init --patch --agent all`.
Use `onAICostRecorded` to persist `decide` and `classify` rows, including failed calls.
Do not register decision adapters as text-generation providers or bypass Plumbus
primitives for application business logic. Guide: `docs/ai/decision-providers.md`.

### Optional add-on: `@plumbus/browser-extension`

`@plumbus/browser-extension` is an optional dev-time scaffolder (version-lock **`0.4.x`**; peer `@plumbus/core` at **`>=0.9.0-beta.0 <0.10.0`**). Apps that want a browser extension UI install it with `@plumbus/ui`:

```
pnpm add @plumbus/ui @plumbus/browser-extension
```

Then run `plumbus browser-extension scaffold`. The generated extension does not depend on `@plumbus/browser-extension` at runtime.

### Optional add-on: `@plumbus/chat` (+ `@plumbus/chat-ui`)

`@plumbus/chat` provides the conversational runtime (`defineChat`, `runChatTurn`, `registerChatRoutes`, policy guards, context sources). It peer-depends on `@plumbus/core` (version-locked `0.9.x`; **runtime floor ≥ 0.7.0** for chat 0.4.x). Apps that want a chat surface install it explicitly:

```
pnpm add @plumbus/chat
pnpm add @plumbus/chat-ui   # React hooks + <ChatPanel /> for browser clients
```

`@plumbus/chat-ui` peer-depends on `@plumbus/chat` (`0.4.x`, **≥ 0.2.0** for this UI line) and reuses React from `@plumbus/ui` in Plumbus apps. Apps without a chat surface install neither.

### Optional add-on: `@plumbus/voice`

`@plumbus/voice` provides the real-time voice runtime (`defineVoice`, `runVoiceTurn`, `registerVoiceRoutes`, built-in websocket / web-speech / browser-tts providers, cost helpers). It peer-depends on `@plumbus/core` (version-locked `0.9.x`). Apps that want speech input/output install it explicitly:

```
pnpm add @plumbus/voice
```

Use it when the product needs speech I/O around an app-owned brain hook. It complements `@plumbus/chat` text surfaces; it is not a speech-to-speech replacement for Plumbus primitives. Start with `docs/voice/` for the runtime, transport, security, and testing guidance.

### Optional add-ons: `@plumbus/voice-*` providers

Cloud/vendor voice providers ship as separate packages that peer-depend on `@plumbus/voice` `0.7.x` (and `@plumbus/core` `0.9.x`); voice-livekit 0.4.0-beta.2+ needs voice 0.7.0-beta.2+ and core 0.9.0-beta.7+. Install only what you use, then **explicitly register** each package’s `*_REGISTRATION` with `createProviderRegistry({ stt/tts/transport })` and pass that registry to routes/workers. CLI/workers also require `app/voice/registry.ts` exporting `voiceProviderRegistry` (optional `voiceProviders`). There is no auto-load / `createRegistryForVoices` / `VOICE_ADDON_PACKAGES`:

```
pnpm add @plumbus/voice-openai     # openai-whisper / openai-realtime STT + openai TTS
pnpm add @plumbus/voice-livekit    # livekit transport + agent worker + browser session
pnpm add @plumbus/voice-soniox     # soniox STT + TTS
pnpm add @plumbus/voice-deepdub    # deepdub TTS
pnpm add @plumbus/voice-elevenlabs # elevenlabs TTS
pnpm add @plumbus/voice-minimax    # minimax TTS
```

**Documented import moves:** `createLiveKitVoiceSession` / `applyClientNoiseCancellation` → `@plumbus/voice-livekit/client`; `createVoiceAgentEntry` / `createInboundAudioStream` / `resolveAgentNoiseCancellationOption` / `startVoiceAgentWorker` / `joinVoiceRoomSession` → `@plumbus/voice-livekit`; OpenAI STT/TTS registrations → `@plumbus/voice-openai`. `/token` is transport-agnostic (`beforeSession.room`). When upgrading an app, follow the **Agent checklist** at the top of `docs/upgrading-voice-provider-packages.md` — install alone does not register providers.

### Optional add-on: `@plumbus/knowledge-base`

`@plumbus/knowledge-base` provides scoped knowledge providers (`defineKnowledgeSource`, `createKnowledgeRegistry`, `staticBlocks`, `ragCorpus`, etc.) for registry-backed grounding in chat, capabilities, and search UIs. It peer-depends on `@plumbus/core` (version-locked `0.9.x`). `@plumbus/chat` optionally peer-depends on `@plumbus/knowledge-base` (`0.4.x`) when using registry-backed context sources. Apps that want named, reusable knowledge sources install it explicitly:

```
pnpm add @plumbus/knowledge-base
```

Apps that only need a single direct RAG corpus in chat can use `ragContext` from `@plumbus/chat` without installing KB. Vector ingest remains in `@plumbus/core` (`plumbus rag ingest`).

### Optional add-on: `@plumbus/storage`

`@plumbus/storage` keeps private, write-once files with a SHA-256 reference (`createMemoryObjectStorage`; `createS3ObjectStorage` from `@plumbus/storage/s3`). It peer-depends on `@plumbus/core` (beta peer `>=0.9.0-beta.0 <0.10.0`) and brings the AWS SDK as a dependency:

```
pnpm add @plumbus/storage
```

Start with `docs/storage/README.md`.

### Optional add-on: `@plumbus/auth` (+ `@plumbus/auth-cognito`)

`@plumbus/auth` provides the OIDC relying-party runtime (`createAuthRuntime`, `/auth/*` routes, opaque server sessions, CSRF, protected PostgreSQL stores). It peer-depends on `@plumbus/core` (version-locked `0.9.x`). Apps that want federated browser login with HttpOnly session cookies install it explicitly:

```
pnpm add @plumbus/auth
pnpm add @plumbus/auth-cognito   # optional — Amazon Cognito hosted UI helpers + server-attested sign-in
```

Pass `createServer({ authenticationRuntime })` from core **0.6.8+**, or export `authenticationRuntime` from `app/server.ts` for apps run by `plumbus dev` / `plumbus start` (core **0.7.8+**; included in this beta family). With `authenticationRuntime` supplied, `auth.secret` is not required for browser deployments. `@plumbus/auth-cognito` peer-depends on `@plumbus/auth` (`0.4.x`). Its `./server` + `./triggers` subpaths (0.2.2+; in the beta line since 0.3.0-beta.1) sign people into a Cognito pool from the server after the app's own passwordless sign-in (magic links, passkeys), with `./testing` providing `startFakeCognito()`; those subpaths depend on the AWS SDK and `jose`, not on `@plumbus/auth`. Start with `docs/auth/` for configuration, sessions, Cognito, and migration from JWT/localStorage scaffolding.

### Optional add-on: `@plumbus/payments` (+ `@plumbus/payments-stripe`)

`@plumbus/payments` moves money for an app through a payment provider, as capabilities/entities/events with signed webhooks: its users or tenants charge their own clients with the app as the platform (seller accounts; direct or destination charges; payment pages, invoices, holds, saved cards, links, subscriptions, disputes, payouts, transfers), and the app bills its own customers for plans (`billing`: seats, usage meters, entitlements, AI usage bridge). It peer-depends on `@plumbus/core` (version-locked `0.9.x`; **runtime floor ≥ 0.7.7** for `field.bigint()` and discovery of exported collections), and optionally `fastify` for the webhook route. `@plumbus/payments-stripe` is the Stripe provider (Connect with Accounts v2 merchant/recipient configurations, Checkout, Billing, Balance Settings, snapshot + thin webhooks, API `2026-08-26.dahlia`); it peer-depends on `@plumbus/payments` (`0.4.x`) and brings the `stripe` SDK as a dependency — apps never add `stripe` themselves:

```
pnpm add @plumbus/payments @plumbus/payments-stripe
```

Apps export `payments` from `app/payments/index.ts`, export `payments.capabilities`, `paymentEntities`, and `paymentEvents` as collections (one line each), and call `registerPaymentRoutes()` from `app/server.ts`. `plumbus payments doctor|webhooks setup|catalog sync|catalog check` load that module dynamically; core never imports the add-on. Money moves only through the payments capabilities and the `payments.platform` / `payments.billing` helpers. Start with `docs/payments/` (every option in `docs/payments/options.md`, kinds of apps in `use-cases.md`, plans in `billing.md`).

### From `@plumbus/ui`

| Package | Provided by |
|---------|-------------|
| next | `dependencies` |
| next-intl | `dependencies` + `peerDependencies` (`^4.0.0`) — prefer generated `i18n/useTranslations` for typed keys |
| react | `dependencies` |
| react-dom | `dependencies` |
| tailwindcss | `dependencies` |
| @tailwindcss/postcss | `dependencies` |
| typescript | `dependencies` |
| @types/react | `dependencies` |
| @types/react-dom | `dependencies` |

Apps add `@plumbus/ui` and never declare these packages: a second declaration pins the app's own copy, which keeps an old (possibly vulnerable) Next after the framework moves on and can load two copies of Next or React. Under pnpm, the app's `pnpm-workspace.yaml` lists them in `publicHoistPattern` so the frontend's `next/*` / `react` imports and its `next` / `tsc` commands resolve the framework's copy (`plumbus create --monorepo` writes it; see `packages/ui/instructions/nextjs-template.md`). `plumbus ui deps` reports a declared copy, a missing hoist or two locked versions on demand (`plumbus doctor` only warns).

Consumer apps run tests with `plumbus test` (wraps vitest). The CLI command resolves vitest from within the framework.

## `@plumbus/core` peer ranges — CRITICAL

When editing `peerDependencies` in any `packages/*/package.json` (releases, new add-ons, compatibility bumps):

- Read `packages/plumbus-core/instructions/peer-dependencies.md` first.
- **Copy literals — do not derive ranges.** During the 0.9 beta most add-ons use exactly `">=0.9.0-beta.0 <0.10.0"` (see `packages/ai-decision/package.json`); the stable 0.8 family on `main` uses `"0.8.x"` (with voice, chat, payments and voice-livekit at `">=0.8.3 <0.9.0"` for `@plumbus/core/sdk`, mcp and api at `">=0.8.12 <0.9.0"` for the transactional idempotency checks added in core 0.8.12, and voice-livekit also `"@plumbus/voice": ">=0.6.1 <0.7.0"`), and at 0.9 stable the beta literal becomes `"0.9.x"`. On `plumbus-next`, voice, chat, payments and voice-livekit use `">=0.9.0-beta.7 <0.10.0"` (or `">=0.9.0-beta.9 <0.10.0"` for security-release floors; voice-livekit also `"@plumbus/voice": ">=0.7.0-beta.2 <0.8.0"` for `@plumbus/voice/session`), and mcp and api use `">=0.9.0-beta.35 <0.10.0"` for the same checks. Never use `^0.x` caret ranges on `@plumbus/core` peers. When an add-on starts using an export added in a later beta or patch, raise its floor the same way and update the table in `peer-dependencies.md`.
- **pnpm passing locally does not prove peers are correct.** Backend Docker installs with **npm**; wrong peers break production builds.

## Release compatibility — core 0.9 family (beta) and core 0.8 stabilization family

The core 0.8 stabilization family (core 0.8.x, UI 0.9.x, MCP 0.7.x, voice 0.6.x, and all other add-ons 0.3.x) is on npm’s default `latest` dist-tag and requires migration and a coordinated cutover (see `docs/upgrading-stabilization.md`). This branch carries the next family on new minor lines: core 0.9.x, UI 0.10.x, MCP 0.8.x, voice 0.7.x, and all other add-ons 0.4.x. The 0.8 numbers went to the stable family on `main`, so the beta line moved up one minor. The family is staged as `-beta.N` prereleases under a branch-named dist-tag (`plumbus-next`; see `docs/upgrading-core-0.9.md`). The publish workflow uses `latest` only for tags whose commit is on `main`; the 0.8 stabilization family stays on `latest` until promotion. Legacy caret updates must not select these packages. New-family Plumbus peers use only the canonical ranges in `packages/plumbus-core/instructions/peer-dependencies.md`; do not widen them to old lines. UI 0.10.x requires core 0.9.x as a shared peer (UI 0.9.x requires core 0.8.x on the stable family), preventing a hidden second core runtime. Historical feature floors elsewhere are not current peer declarations.

## Coding Conventions

- **ESM only** — all imports require `.js` extensions (Node16 module resolution)
- **Strict TypeScript** — `noUncheckedIndexedAccess`, `noUnusedLocals`, `noUnusedParameters`
- **`as const` enums** — never TS `enum`; use `as const` objects + type extraction
- **Zod schemas** — all validation uses Zod, never manual type guards
- **`Object.freeze`** — all `define*()` outputs are deeply frozen
- **Structured errors** — use constructors from `src/errors/`, never raw `throw new Error`
- **Barrel imports** — import from `src/<module>/index.ts`, never from internal files
- **Context injection** — `ExecutionContext` is passed to handlers; no globals or singletons

### Naming

| Element | Pattern | Example |
|---------|---------|---------|
| Source files | kebab-case | `schema-generator.ts` |
| Types/interfaces | PascalCase | `CapabilityDefinition` |
| Functions | camelCase | `defineCapability` |
| Constants (as const) | PascalCase | `CapabilityKind` |
| Test files | `<subject>.test.ts` | `defineCapability.test.ts` |

### Module Structure

```
src/<module>/
├── index.ts              # Public barrel — only file imported by other modules
├── <implementation>.ts
└── __tests__/
    └── <name>.test.ts
```

## Testing

Use Node 22.12+ on the 22.x line, Node 24.x, or Node 26+. Framework test parallelism uses `VITEST_MAX_WORKERS`; old thread/fork limits and `poolOptions` no longer apply. See `docs/upgrading-vitest.md`.

Integration prerequisites for `pnpm test`: the stabilization fixtures start their own processes and need `redis-server` plus PostgreSQL 16 binaries (`PLUMBUS_TEST_POSTGRES_BIN` overrides `/usr/lib/postgresql/16/bin`); the core `*.pg.test.ts` suites (durable dispatch, approvals, tenant data planes) connect to an isolated PostgreSQL test database set through `PLUMBUS_TEST_PG_HOST`, `PLUMBUS_TEST_PG_PORT`, `PLUMBUS_TEST_PG_DATABASE`, `PLUMBUS_TEST_PG_USER`, and `PLUMBUS_TEST_PG_PASSWORD`, and fail without one. See `docs/testing/testing-guide.md`.

- **Vitest 5.0.5** — tests in `src/<module>/__tests__/*.test.ts`
- Use `createTestContext()` for a fully-mocked `ExecutionContext`
- Test through `runCapability()` / `simulateFlow()`, not internals
- Tests must be self-contained — no shared mutable state
- Always test both success and error paths
- **CRITICAL: Every code change must include corresponding test updates or new tests. No change ships without tests.**

## Adding New Features

- **New package**: scaffold under `packages/<name>/` and follow [`.agents/skills/new-package-instructions/SKILL.md`](.agents/skills/new-package-instructions/SKILL.md) — every publishable package needs `instructions/`, README links, and `"instructions"` in `package.json` `files`
- **New module**: create `src/<module>/index.ts` + `__tests__/` + re-export from `src/index.ts`
- **New CLI command**: `src/cli/commands/<name>.ts` with `register<Name>Command()`, add export to `commands/index.ts`, register its lazy metadata entry in `src/cli/lazy-commands.ts` (loaded by `cli.ts`), and add it to the eager-vs-lazy drift-guard test in `src/cli/__tests__/cli.test.ts`
- **New define function**: `src/define/define<Primitive>.ts` + types in `src/types/` + validate with Zod + freeze output
- **New translation catalog**: `src/cli/commands/translation.ts` scaffolds to `app/translations/<name>.translation.ts`
- **New governance rule**: add to `src/governance/rules/`, register in `rules/index.ts` — advisory only

## Barrel Structure

- Each module has an `index.ts` barrel with a doc comment explaining the module’s purpose
- `src/index.ts` is split into **TIER 1** (SDK surface) and **TIER 2** (CLI/tooling internals)
- `src/cli/commands/index.ts` exports all `register*Command()` functions
- When adding exports to `src/index.ts`, place them in the correct tier

## Key Design Decisions

- **Contract-first**: `define*()` functions are the source of truth for everything
- **Deny-by-default security**: no matching access policy = denial
- **Advisory governance**: warnings only, never hard blocks
- **Outbox pattern**: action/eventHandler writes and event emits share a DB transaction by default (at-least-once dispatch); opt out with `execution.transactionalOutbox: false` or per-capability `transactional: false`
- **Biome**: Biome for linting and formatting. `tsc --noEmit` remains the type-checking gate

## Detailed Documentation

For architecture, SDK reference, and design rationale, read files under `docs/`:

- `docs/getting-started/` — installation, quick start, development workflow, tutorial
- `docs/architecture/` — system overview, execution lifecycle, workers and queues, diagrams
- `docs/core-concepts/` — capabilities, entities, flows, events, prompts, translations, governance
- `docs/sdk-reference/` — define functions, execution context, data layer, configuration (worker observability)
- `docs/cli/` — all CLI commands and options (incl. `browser-extension scaffold`)
- `docs/security/` — security model, auth, tenant isolation
- `docs/upgrading-core-0.9.md` — core 0.9 beta family: version table, breaking changes, beta dist-tag
- `docs/upgrading-stabilization.md` — core 0.8 stabilization family, migrations, worker cutover, schedule reconciliation, and agent wiring v21
- `docs/upgrading-vitest.md` — Vitest 5.0.5 toolchain upgrade, Node floor, and `VITEST_MAX_WORKERS`
- `docs/upgrading-security-release.md` — coordinated security release, compatibility checks, and agent wiring v16
- `docs/upgrading-classification.md` — core 0.7.4, decision packages 0.2.2, and classification agent wiring v17
- `docs/upgrading-voice-and-decision-release.md` — core 0.7.2, chat/provider 0.2.2, voice 0.5.2, and initial decision-package releases
- `packages/plumbus-core/instructions/upgrading-security-release.md` — packaged consumer-agent upgrade checklist
- `docs/auth/` — OIDC RP runtime (`@plumbus/auth`), sessions, CSRF, Cognito, deployment
- `docs/payments/` — sellers charging their clients and the app billing its own customers (`@plumbus/payments`, `@plumbus/payments-stripe`); every option in `options.md`, use cases, billing, Stripe, webhooks
- `docs/ai/` — prompts, RAG, cost tracking, prompt caching, image input, Bedrock, decision providers (TypeSafe/Jev, Laya, OpenAI Decisions), 0.6.0 ledger upgrade
- `docs/testing/` — test utilities, patterns, examples
- `docs/ui/` — client generation, hooks, Next.js scaffolding
- `docs/agents/` — agent setup, framework-first guardrails
- `docs/chat/` — conversational runtime (defineChat, policies, context sources, evals)
- `docs/chat-ui/` — React hooks and `<ChatPanel />` for the chat turn protocol
- `docs/voice/` — realtime speech I/O (defineVoice, providers, transports, security, testing)
- `docs/voice/voice-cloning.md` — persisted client voice clones, ownership-aware HTTP, preview vs long-form
- `docs/voice/livekit-continuous-voice.md` — LiveKit continuous voice sessions
- `docs/ai/spending-limits.md` — hard AI spending limits (reservations in PostgreSQL)
- `docs/storage/` — private, write-once object storage (`@plumbus/storage`)
- `docs/knowledge-base/` — scoped knowledge providers and registry (`@plumbus/knowledge-base`)
- `docs/mcp/` — serve capabilities to AI agents (stdio + HTTP, skill files)
- `docs/mcp/tasks-and-jobs.md` — MCP task lifecycle and background jobs
- `docs/mcp/transports.md` — fail-closed pre-execution audit (`beforeToolCall`) and per-tool-call observability (`onMcpToolCall`)
- `docs/api/` — partner API contracts, OpenAPI export, manifest validation, compatibility diff
- `packages/browser-extension/instructions/` — browser extension scaffold prerequisites (auth, CORS)
- `packages/plumbus-core/instructions/peer-dependencies.md` — **required reading** before editing add-on `peerDependencies` on `@plumbus/core`
- `packages/plumbus-core/instructions/deployment.md` — production deployment, Docker, environment variables
- `packages/plumbus-core/instructions/upgrading-0.5-capabilities.md` — consumer agent playbook for 0.5.x capability invocation breaking changes
- `docs/upgrading-workers.md` — 0.5.0 workers/queues migration and breaking-behavior checklist
- `docs/upgrading-capability-names.md` — canonical capability names, invoke policy, flow auth snapshot
- `docs/upgrading-voice-provider-packages.md` — 0.4.0 voice provider add-on packages migration

## Documentation — CRITICAL

Before making changes, read the relevant docs under `docs/` to understand the current design and conventions.

After making changes, update the corresponding documentation in `docs/`. **This is mandatory — every code change must include documentation updates.** Outdated docs are worse than no docs.

## Canonical Agent Instructions

`AGENTS.md` is the canonical framework instruction file. `CLAUDE.md` imports it with the literal line `@AGENTS.md`; do not duplicate the shared instructions. Edit shared guidance only in `AGENTS.md`. Keep the import intact and never add a reverse import from `AGENTS.md` to `CLAUDE.md`. Claude-specific notes, if needed, belong below the import.

## Agent Safety

- Framework-first is mandatory. When modifying consumer-facing agent templates, docs, or instruction files, preserve the rule that Plumbus primitives and `ctx.*` subsystems are the required implementation path for app business logic.
- Read-only git inspection is allowed: `git status`, `git diff`, `git log`, `git show`.
- Do **not** run destructive git commands without explicit user approval: `git checkout` when restoring files, `git restore`, `git reset`, `git clean`, `git push --force`, branch deletion, or tag deletion.
- Do **not** overwrite or discard user changes to clean up a worktree. If reverting or discarding work is being considered, stop and ask first.
- `packages/*/instructions/` are consumer-facing AI instructions. Leave them alone unless the task explicitly targets agent guidance or framework instruction behavior.

## Linting & Formatting

- **Tool**: [Biome](https://biomejs.dev/) — single tool for both linting and formatting
- **Config**: `biome.json` at repo root
- **Lint**: `pnpm lint` (or `npx biome lint ./src` in a package)
- **Format**: `pnpm format` (or `npx biome format --write ./src` in a package)
- **Check format**: `pnpm format:check`
- **Suppress a rule inline**: `// biome-ignore lint/ruleName: reason`
- **Suppress for entire file**: `// biome-ignore-all lint/ruleName: reason` (at top of file)
- Do **not** use ESLint, Prettier, or any other linter/formatter — Biome replaces all of them
- Biome rule names differ from ESLint (e.g. `noNonNullAssertion` not `@typescript-eslint/no-non-null-assertion`)

### Mandatory Validation — CRITICAL

After **every** code change, you **must** run all four checks before considering the work done:

```bash
pnpm lint          # Biome lint — zero errors, zero warnings
pnpm format:check  # Biome format — zero formatting drift
pnpm typecheck     # tsc --noEmit — zero type errors
pnpm test          # Vitest — all tests pass
```

**`pnpm lint` and `pnpm format:check` are separate commands.** Passing lint does NOT mean formatting is correct. Both must pass. If `format:check` fails, run `pnpm format` to auto-fix, then verify with `format:check` again.

Do **not** push, commit, or report completion until all four commands succeed.

### Zero-Tolerance Lint Policy

- **All lint rules are errors** — `pnpm lint` must produce zero errors and zero warnings
- **`noExplicitAny`**: turned **off** — `any` is allowed where needed (test mocks, Zod generics, FFI)
- **`noConsole`**: turned **off** — `console.*` is used intentionally in CLI and logger code
- **`noNonNullAssertion`**: **error** — never use `!` postfix; prefer optional chaining (`?.`), nullish coalescing (`??`), or explicit guards
- **`noUnusedVariables`**: **error** — no dead code
- **No new warnings allowed** — every PR must pass `pnpm lint` cleanly

## Files You Should Not Edit

- `dist/`, `node_modules/`, `.turbo/` — generated/managed
- `design/`, `general-desc/` — reference documentation (gitignored)
