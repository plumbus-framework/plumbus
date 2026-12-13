# Plumbus Framework

## Release family 0.9.0 (beta)

This package requires an explicit upgrade from its previous minor line. Current Plumbus peers (core 0.9 beta family, npm dist-tag `plumbus-next`): `@plumbus/api` `>=0.4.0-beta.0 <0.5.0`, `@plumbus/ai-bedrock` `>=0.4.0-beta.0 <0.5.0`, `@plumbus/mcp` `>=0.8.0-beta.0 <0.9.0`. Install the matching versions of all Plumbus packages the app uses; do not bypass peer checks with `--force` or `--legacy-peer-deps`. Historical feature floors below describe earlier releases, not compatibility with this new family. Read `instructions/stabilization.md` and refresh agent wiring with `plumbus init --patch --agent all` (v21).


Plumbus is an AI-native, contract-driven TypeScript application framework. You build applications by composing six primitives — **Capabilities**, **Entities**, **Events**, **Flows**, **Prompts**, and **Translations** — through a controlled execution context (`ctx`). Optional add-on packages extend the surface when installed explicitly: `@plumbus/api` (partner HTTP API), `@plumbus/mcp` (AI agent tools), `@plumbus/chat` (+ `@plumbus/chat-ui`), `@plumbus/voice`, `@plumbus/knowledge-base`, `@plumbus/ui` (web UI generation), and `@plumbus/browser-extension`.

For core **0.8** and core **0.9** beta upgrades, read [the stabilization checklist](./stabilization.md) and refresh wiring with `plumbus init --patch --agent all` (**v21**). Apps upgrading from before core 0.7 must also apply [the earlier security checklist](./upgrading-security-release.md).

## Shared agent instructions

With wiring v21, `AGENTS.md` is canonical and `CLAUDE.md` imports it with `@AGENTS.md`. Edit shared notes in `AGENTS.md`; keep Claude-specific notes outside its managed import block. Do not duplicate the shared instructions or add a reverse import. `plumbus init --patch --agent all` migrates generated clones while preserving notes outside managed blocks. Claude-only setup creates the canonical target too. Inline recipes live in `AGENTS.md`. Run `plumbus doctor` after updating; it checks the import and target version.

## Non-Negotiable Guardrails

- Plumbus primitives are the application architecture, not optional helpers.
- **Capabilities are the only entry point for business logic.** If behavior does not belong in a capability directly, it should be orchestrated by a flow, emitted as an event, modeled as an entity, or wrapped in a prompt.
- Use framework extension points and `ctx.*` subsystems before inventing custom controllers, service layers, job runners, event buses, or direct infrastructure integrations.
- If the correct primitive is unclear, stop and ask which Plumbus extension point should own the behavior.
- When editing add-on `peerDependencies` on `@plumbus/core` in `packages/*/package.json`, read [`peer-dependencies.md`](./peer-dependencies.md) and copy literals from `packages/ai-decision/package.json` — never derive semver ranges.

## Core Abstractions

| Primitive | Purpose | Defined with |
|-----------|---------|--------------|
| **Capability** | Discrete unit of business logic (query, action, job, event handler) | `defineCapability()` |
| **Entity** | Data model with classification, retention, relations | `defineEntity()` |
| **Event** | Domain fact emitted by capabilities, consumed by handlers/flows | `defineEvent()` |
| **Flow** | Multi-step workflow orchestrating capabilities | `defineFlow()` |
| **Prompt** | AI interaction template with typed input/output | `definePrompt()` |
| **Translation** | i18n catalog of localized strings consumed via `ctx.translations` | `defineTranslation()` |

## Execution Context (`ctx`)

Every capability handler receives `ctx` — the scoped runtime context:

| Property | Purpose |
|----------|---------|
| `ctx.auth` | Authenticated identity — userId, roles, scopes, tenantId |
| `ctx.data` | Entity repositories — `ctx.data.User.findById(id)` |
| `ctx.events` | Event emission — `ctx.events.emit("order.placed", payload)` |
| `ctx.jobs` | Queue a job with caller auth; built-in transactions persist intent before post-commit publication |
| `ctx.flows` | Flow orchestration — `ctx.flows.start("processRefund", input)` |
| `ctx.ai` | AI operations — generate, extract, classify, retrieve |
| `ctx.audit` | Audit logging — `ctx.audit.record("user.updated", meta)` |
| `ctx.errors` | Structured errors — validation, notFound, forbidden, conflict, internal |
| `ctx.logger` | Structured logging — info, warn, error |
| `ctx.time` | Time utilities — `ctx.time.now()` |
| `ctx.config` | Read-only application configuration |
| `ctx.security` | Security service — policy evaluation and access enforcement |
| `ctx.translations` | Localized string resolution — `ctx.translations.t("errors.notFound")` |
| `ctx.capabilities` | Cross-capability invocation — `ctx.capabilities.invoke('domain.name', input)` |

## Consumption Surfaces

Capabilities can be consumed by:

| Surface | Default | Opt-in |
|---------|---------|--------|
| **HTTP** (REST) | Auto-generated for every `query` / `action` / `job` capability | — |
| **Partner API** | Off | `exposeAs: ['api']` + `@plumbus/api` + `registerApiRoutes()` in `app/server.ts` |
| **Typed TS clients** (`@plumbus/ui`) | Generated by `plumbus ui generate` | — |
| **MCP** (Model Context Protocol) | Off | Add `exposeAs: ['mcp']` to selected capabilities; install `@plumbus/mcp`; run `plumbus mcp serve` |

The same `executeCapability()` pipeline (validation → access → handler → audit) runs for every surface. See `node_modules/@plumbus/core/instructions/mcp.md` (core surface) and `node_modules/@plumbus/mcp/instructions/README.md` (runtime recipes) for MCP.

## How Subsystems Connect

1. **Capabilities** are the only entry points for business logic. HTTP routes are auto-generated from capability contracts; selected capabilities may additionally be exposed to AI agents via MCP (`exposeAs: ['mcp']`).
2. **Entities** provide typed data access via repositories injected on `ctx.data`.
3. **Events** are emitted inside capabilities (`ctx.events.emit`), persisted via the outbox pattern (same transaction as data), then dispatched to consumers.
4. **Flows** orchestrate multiple capabilities in sequence, with support for conditional branching, parallel execution, waits, and delays. Flows can be triggered by events or cron schedules.
5. **Prompts** provide structured AI interactions. Capabilities invoke AI via `ctx.ai.generate({ prompt: "promptName", input })`.
6. **Security** is deny-by-default. Every capability declares an `access` policy. The framework evaluates it against `ctx.auth` before executing the handler.
7. **Audit** records are automatically created for capability executions, data mutations, and AI invocations.
8. **Governance** rules analyze the entire system (entities, capabilities, flows, events, prompts) and produce advisory signals — warnings, not blockers.

## Project Structure

### Flat layout (default)

```
app/
  capabilities/<domain>/<name>/
    capability.ts     # Contract (defineCapability)
    impl.ts           # Handler implementation
    tests/            # Tests
  flows/<domain>/<name>/
    flow.ts           # Contract (defineFlow)
    tests/
  entities/
    <name>.entity.ts  # Entity definition
  events/
    <name>.event.ts   # Event definition
  prompts/
    <name>.prompt.ts  # Prompt definition
  translations/
    <name>.translation.ts  # Translation catalog
config/
  app.config.ts       # PlumbusConfig
  ai.config.ts        # AI provider configuration
```

### Monorepo layout (`plumbus create --monorepo`)

```
backend/              # Plumbus app — same structure as flat layout above
  app/
  config/
  package.json
frontend/             # Populated by `plumbus ui nextjs`
  src/
  package.json
libs/shared/          # Shared type definitions (auto-generated)
  types/
  package.json
pnpm-workspace.yaml   # pnpm workspaces root
package.json          # Private root — delegates scripts via pnpm -r
```

In monorepo mode the `app/` and `config/` directories live under `backend/`. The CLI auto-detects the layout.

### Discovery

The CLI registers every capability, entity, flow, event, prompt, and translation **exported** from a file under the matching `app/` directory (file names and nesting are free). An exported array, or a plain object without a `name` field, is expanded one level, so an add-on's collections register with one line each — for example `export const paymentCapabilities = payments.capabilities` and `export { paymentEntities } from '@plumbus/payments'`. A definition exported both alone and inside a collection is registered once.

## Framework-Provided Dependencies

The framework provides common dependencies — **consumer apps must NOT install them separately**. Import through the framework's subpath exports:

| Dependency | Import from | Usage |
|-----------|-------------|-------|
| **Zod** | `@plumbus/core/zod` | `import { z } from "@plumbus/core/zod"` |
| **Vitest** | `@plumbus/core/testing` | `import { describe, it, expect } from "@plumbus/core/testing"` |
| **Playwright** | `@plumbus/core/testing` | `import { chromium } from "@plumbus/core/testing"` |
| **Vitest Config** | `@plumbus/core/vitest` | `import { defineConfig } from "@plumbus/core/vitest"` |

**CRITICAL**: Never add `zod`, `vitest`, `playwright`, or `@playwright/test` to a consumer app's `package.json`. They are provided by `@plumbus/core`.

**Runtime-only entry (core 0.8.3+):** `@plumbus/core/sdk` exports the same runtime API as `@plumbus/core` (primitives, `ctx`, data, auth, events, flows, AI, config) without the CLI commands and governance tooling, so a process that imports it loads less code. It is the same implementation, not a second runtime. Use it in long-running worker code such as voice runtimes; keep `@plumbus/core` everywhere else. `plumbus voice build` rewrites voice-worker imports to it automatically.

### CLI Commands

| Task | Command |
|------|---------|
| Run tests | `plumbus test` |
| Watch mode | `plumbus test --watch` |
| Run e2e tests | `plumbus test --config frontend/e2e/vitest.config.e2e.ts` |
| Dev server | `plumbus dev` |

## Server Extensions (`app/server.ts`)

The optional `app/server.ts` file exports hooks that customize server behavior. The framework auto-discovers this file on `plumbus dev`, `plumbus start`, and `plumbus worker`.

Read [stabilization.md](./stabilization.md) for the core 0.8 / 0.9 beta migration and wiring v21.

### Available Hooks

| Hook | When it fires | Use for |
|------|--------------|---------|
| `onRoutesRegistered` | After capability routes are registered | Adding custom routes (e.g. streaming endpoints) |
| `onCapabilityError` | After a capability returns a non-success result in an HTTP route, flow step, job, or event handler (`info.source`: `'http'`, `'flow'`, `'job'`, `'event'`) | Logging capability failures to a system log table |
| `onEventDeadLetter` | After event dead-letter persistence; best-effort identifiers-only notification | Terminal delivery alerts |
| `onFlowError` | After a flow fails permanently (retries exhausted) | Logging flow failures to a system log table |
| `onProcessError` | On uncaught exceptions, unhandled rejections, Fastify-level errors and failed scripts (`runScript`) | Reporting process-level errors that bypass capability/flow hooks (logs, alerts, Sentry). `plumbus start`, `dev` and `worker` keep running after them (core 0.9.0-beta.5+) |
| `classifyProcessError` | Before an uncaught exception or unhandled rejection is reported (core 0.9.0-beta.5+) | Naming an error the app knows to be harmless; it is reported as a `warning` |
| `resolveAiOverrides` | Before each AI call | Dynamic model/provider configuration from DB |
| `onAICostRecorded` | After each AI cost record is written | Custom cost analytics or billing hooks |
| `aiProviderConcurrency` | Around each provider attempt | Immediate per-tenant/provider/package concurrency admission |
| `resolveAIProviderHeaders` | Before each provider attempt | Trusted W3C propagation headers |
| `onAIProviderSpan` | After each provider attempt | Export provider client spans |
| `enableStrictStructuredOutputs` | Server bootstrap | Global toggle for strict structured-output mode |
| `credentials` | Server bootstrap | Optional host credential catalog (`export const credentials`). Passed to `createServer({ credentials })`. Names, types, refs, and public labels only — secrets stay in the host resolver. |
| `authenticationRuntime` | Server bootstrap (core 0.7.8+; included in every 0.8 and 0.9 release) | Browser sign-in with `@plumbus/auth` (`createAuthRuntime(...)`): the same value `createServer({ authenticationRuntime })` takes |

### Error Capture Coverage

The framework provides the following hooks. Queue/persistence failures also have separate logs and delivery audits:

| Error Type | Hook | Source Field |
|------------|------|-------------|
| Capability failure (handler throw, validation, access) in HTTP routes, flow steps, jobs, and event handlers | `onCapabilityError` | capability name, domain, error code, `source` |
| Flow permanent failure (retries exhausted) | `onFlowError` | flow name, step, execution ID |
| Uncaught exception | `onProcessError` | `source: 'uncaughtException'`, `severity` |
| Unhandled promise rejection | `onProcessError` | `source: 'unhandledRejection'`, `severity` |
| Failed one-shot script run through `runScript` | `onProcessError` | `source: 'script'` |
| Fastify request error (malformed request, timeout) | `onProcessError` | `source: 'fastify'` |

`onCapabilityError` fires once per failed attempt: an event handler that fails on all N delivery attempts fires N times, and a retried flow step fires once per failed attempt. A failed job fires once. `sourceIp` and `userAgent` are set only for `source: 'http'`. Rejections before the capability runs (HTTP authentication, the worker's event/job payload and access checks) and nested `ctx.capabilities.invoke()` calls do not fire it.

### Example: Full Error Logging

```ts
import type { ServerConfig } from '@plumbus/core';

// Capability errors
export const onCapabilityError: NonNullable<ServerConfig['onCapabilityError']> = async (info) => {
  await db.insert({ level: 'error', message: `[${info.capabilityName}] ${info.errorMessage}`, source: 'backend' });
};

// Flow errors
export const onFlowError = async (info) => {
  await db.insert({ level: 'error', message: `[flow:${info.flowName}] ${info.error}`, source: 'flow-engine' });
};

// Process-level errors (uncaught exceptions, unhandled rejections, Fastify errors)
export const onProcessError: NonNullable<ServerConfig['onProcessError']> = async (info) => {
  await db.insert({ level: 'error', message: `[${info.source}] ${info.message}`, stack: info.stack, source: 'backend' });
};
```

Hook failures are isolated and logged to prevent logging from breaking the application.

### Process-level errors: servers stay up, scripts exit

Long-running processes (`plumbus start`, `dev`, `worker`) never exit on an uncaught exception or unhandled rejection (core 0.9.0-beta.5+). The handler is always installed, with or without `onProcessError`. Each error is logged and passed to `onProcessError` with a `severity`:

- `'warning'` for an error `classifyProcessError` names as known-harmless (`known` holds the name);
- `'error'` for every other error;
- `'critical'`, once per window, when the same unknown error (same class, message and first stack frame) repeats 5 times within 60 s (`repeated: { count, windowMs }`). The process still keeps serving and `/ready` is not changed, so a load balancer does not take it out of service: alert on this report.

`info.error` is the thrown value itself, for reporters that capture it whole. Recognise known errors by structure (error class, `code`, the frame that threw), never by wording:

```ts
// app/server.ts
export const classifyProcessError = (error: unknown) =>
  error instanceof TypeError && /\bnextWrite\b/.test(error.stack ?? '') ? 'postgres-closed-socket-write' : undefined;
```

One-shot scripts must exit non-zero on failure, so a deploy or CI step stops. Plumbus's own one-shot commands (`migrate`, `generate`, `flow schedule sync`, …) already do. Wrap an app's own scripts in `runScript`: it reports the failure (or any uncaught error while the script runs) to the hook you pass, waits up to `reportTimeoutMs` (5 s), prints it, and exits with code 1.

```ts
import { runScript } from '@plumbus/core';
await runScript(async () => { /* … */ }, { onProcessError: report });
```
