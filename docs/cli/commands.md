# CLI Reference

The `plumbus` CLI provides commands for scaffolding, development, governance, migrations, and AI agent integration.

## Commands at a Glance

| Command | Purpose |
|---------|---------|
| `plumbus create` | Scaffold a new Plumbus application |
| `plumbus init` | Generate AI agent wiring files |
| `plumbus dev` | Start development server with hot reload |
| `plumbus start` | Start production server (no watchers, requires `AUTH_SECRET`) |
| `plumbus worker` | Background worker process (split deployments) |
| `plumbus events` | Outbox status, dead-letter ops, event replay |
| `plumbus flow dead-letter` | List and retry failed flow executions |
| `plumbus flow schedule list` | List scheduled flows with cron and next/last run times |
| `plumbus flow schedule sync` | Preview or apply revision-checked schedule reconciliation |
| `plumbus doctor` | Check environment readiness |
| `plumbus generate` | Generate types, OpenAPI specs, manifests, and the type registry |
| `plumbus capability new` | Scaffold a new capability |
| `plumbus flow new` | Scaffold a new flow |
| `plumbus compile-flows` | Compile `defineFlow` modules into signed FlowDefinition JSON |
| `plumbus entity new` | Scaffold a new entity |
| `plumbus event new` | Scaffold a new event |
| `plumbus prompt new` | Scaffold a new prompt |
| `plumbus verify` | Run governance rules |
| `plumbus certify` | Run compliance profile assessment (`certify policy <name>`) |
| `plumbus api` | Partner API manifest validate, OpenAPI/docs export, diff |
| `plumbus payments` | Payments add-on: `doctor` (config + provider checks), `webhooks setup`, `catalog sync` / `catalog check` (billing plans at the provider) |
| `plumbus voice build` | Compile scoped voice app modules into an empty output directory |
| `plumbus voice worker` | LiveKit realtime voice worker; optional `--compiled <directory>` |
| `plumbus e2e` | Run Playwright browser E2E suites |
| `plumbus migrate` | Database migration commands |
| `plumbus db` | Database lifecycle management (create, reset) |
| `plumbus rag ingest` | Ingest documents into RAG vector store |
| `plumbus run` | Run app command scripts from app/commands/ |
| `plumbus seed` | Run seed files to populate the database |
| `plumbus agent` | AI agent brief and sync commands |
| `plumbus ui` | Generate UI modules, Next.js scaffolds, and E2E test stubs |
| `plumbus browser-extension scaffold` | Scaffold a WXT Chrome/Firefox extension |
| `plumbus upgrade` | Migrate legacy artifacts after framework upgrades |
| `plumbus test` | Run tests using vitest (provided by the framework) |
| `plumbus mcp serve` | Start MCP server (stdio or HTTP) for `exposeAs: ['mcp']` capabilities |
| `plumbus mcp generate` | Generate MCP manifest and skill files only |
| `plumbus mcp list-tools` | List MCP-exposed tool names and descriptions |
| `plumbus translation new` | Scaffold a new translation catalog |
| `plumbus translation export` | Export translations to JSON or XLIFF for translators |
| `plumbus translation import` | Import translated files back into the catalog |
| `plumbus translation status` | Report translation coverage per namespace and locale |

## Installation

```bash
npm install @plumbus/core
# or
pnpm add @plumbus/core
```

The CLI is available as `plumbus` (or `npx plumbus`).

---

## Commands

### plumbus create

Scaffold a new Plumbus application.

```bash
plumbus create <app-name> [options]
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `--database <type>` | `string` | `postgresql` | Database type |
| `--auth <provider>` | `string` | `jwt` | Auth provider (`jwt`, `clerk`, `auth0`) |
| `--ai <provider>` | `string` | `openai` | AI provider (`openai`, `anthropic`) |
| `--compliance <profiles>` | `string` | — | Comma-separated compliance profiles |
| `--monorepo` | `boolean` | `false` | Scaffold a pnpm-workspace monorepo with backend, frontend, and shared libs |
| `--ci` | `boolean` | `false` | Scaffold a starter GitHub Actions CI workflow (`.github/workflows/ci.yml`) |
| `--git` | `boolean` | `false` | Initialize git repository |
| `--skip-install` | `boolean` | `false` | Skip dependency installation |

**Example:**

```bash
plumbus create my-app --auth jwt --ai openai --compliance SOC2,GDPR --git
```

Generated structure (flat — default):

```
my-app/
├── package.json
├── tsconfig.json
├── biome.json
├── .env.example
├── .gitignore
├── README.md
├── .vscode/
│   └── settings.json
├── config/
│   ├── app.config.ts
│   └── ai.config.ts
└── app/
    ├── capabilities/
    ├── entities/
    ├── events/
    ├── flows/
    └── prompts/
```

**Monorepo mode** (`--monorepo`):

```bash
plumbus create my-app --monorepo --auth jwt --ai openai
```

```
my-app/
├── pnpm-workspace.yaml
├── package.json          # workspace root
├── tsconfig.base.json
├── biome.json
├── .gitignore            # uses **/.plumbus/generated/ glob
├── backend/
│   ├── package.json      # @my-app/backend
│   ├── tsconfig.json
│   ├── .env.example      # DB, queue, AI env vars
│   ├── config/
│   └── app/              # capabilities, entities, flows, events, prompts
├── frontend/
│   ├── package.json      # @my-app/frontend
│   ├── tsconfig.json
│   └── src/
└── libs/shared/
    ├── package.json      # @my-app/shared
    ├── tsconfig.json
    └── types/            # populated by plumbus generate
```

Cross-package dependencies use `workspace:*`. `plumbus generate` writes shared types to `libs/shared/types/`, and `plumbus ui nextjs` defaults to the `frontend/` package.

---

### plumbus init

Generate AI agent wiring files so coding agents (Copilot, Cursor, etc.) understand the framework and its mandatory guardrails.

```bash
plumbus init [options]
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `--agent <format>` | `string` | `all` | Agent format: `copilot`, `cursor`, `agents-md`, `claude`, or `all` (default generates all four) |
| `--inline` | `boolean` | `false` | Inline instructions instead of referencing files |
| `--patch` | `boolean` | `false` | Update Plumbus-managed sections and create missing files |
| `--force` | `boolean` | `false` | Replace existing generated wiring files outright |
| `--dry-run` | `boolean` | `false` | Show what would change without writing files |

**Example:**

```bash
plumbus init
plumbus init --agent copilot
plumbus init --agent cursor
plumbus init --agent agents-md
plumbus init --agent claude
plumbus init --agent all
plumbus init --patch
plumbus init --force
plumbus init --patch --dry-run
```

Files generated:

| Format | File | Purpose |
|--------|------|---------|
| `copilot` | `.github/copilot-instructions.md` | GitHub Copilot instructions |
| `cursor` | `.cursor/rules/plumbus.mdc`, `.cursor/rules/plumbus-capabilities.mdc` | Cursor rules files |
| `agents-md` | `AGENTS.md` | Generic agent instruction file |
| `claude` | `AGENTS.md`, `CLAUDE.md` | Shared instructions plus a managed Claude import |
| (all formats) | `.plumbus/briefs/project.md` | Project brief for `plumbus agent` |

Wiring v21 keeps shared root instructions in `AGENTS.md`; `CLAUDE.md` contains `@AGENTS.md`. Claude-only setup creates both files, including in monorepos. `--inline` embeds core recipes in the canonical file. Patching migrates old generated clones and preserves notes outside each managed block. If Claude needs an existing custom `AGENTS.md` without a managed block, a new block is appended without removing the existing text. Existing unmanaged Claude imports remain intact. Symlinks and reverse/self imports are preserved for explicit repair. See [agent setup](../agents/agent-setup.md#claude-code-claudemd).

Generated files include:

- framework-first rules that tell agents to implement business logic through Plumbus primitives
- references to the packaged SDK instruction files
- destructive git safety guidance that requires explicit user approval before discard or history-rewrite commands

Behavior by mode:

- `plumbus init` creates missing wiring files and preserves existing files; Claude setup can append a missing managed block to an existing custom `AGENTS.md` without removing its text
- `plumbus init --patch` refreshes Plumbus-managed sections, creates missing targets, and preserves surrounding custom notes; Claude setup can append a missing canonical block
- `plumbus init --force` replaces existing regular wiring files; symlinks and reverse-import pairs are preserved for explicit repair
- `plumbus init --dry-run` previews the changes without writing files

Existing project briefs are preserved by `plumbus init`; use `plumbus agent sync` to refresh them.

---

### plumbus dev

Start the development server with hot reload. Runs API and worker pool colocated (default `PLUMBUS_RUNTIME_ROLE=all`) with **in-memory** queues regardless of Redis configuration.

```bash
plumbus dev [options]
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `-p, --port <number>` | `number` | — | **Required** unless `PLUMBUS_DEV_PORT` is set. Server port. No default listen port is assumed. |
| `-H, --host <string>` | `string` | `localhost` | Server host |
| `--json` | `boolean` | `false` | Output in JSON format |

Override with `PLUMBUS_RUNTIME_ROLE=api` or `worker` to test split deployments locally (Redis recommended when splitting).

---

### plumbus start

Start the production server. Unlike `plumbus dev`, this command has no watchers, forces `environment: "production"`, and fails fast if `AUTH_SECRET` is missing.

```bash
plumbus start [options]
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `-p, --port <port>` | `string` | — | **Required** unless `PLUMBUS_START_PORT` is set. Server port. No default listen port is assumed. |
| `-H, --host <host>` | `string` | `0.0.0.0` | Server host |

Behavior:

- Loads `config/app.config.ts` with `environment: "production"` and runs `validateConfig` (fails if required env vars are missing).
- Discovers resources from `app/`, populates registries, connects to the database.
- Loads server extensions from `app/server.ts` if present (`onRoutesRegistered`, `resolveAiOverrides`, `onCapabilityError`, `onProcessError`, `classifyProcessError`, `onBoot`, `onShutdown`, `idempotencyStore`, `onAICostRecorded`, `aiProviderConcurrency`, `resolveAIProviderHeaders`, `onAIProviderSpan`, `onFlowError`, `enableStrictStructuredOutputs`, `credentials`, `authenticationRuntime`, `bodyLimit`, `requestIds` (opt-in request ids on answers; `{ expose: true }`), `schedulePlanes`, `frameworkRetention` (opt-in pruning of finished framework rows by the worker pool), and the data-plane resolver family `dataPlaneResolver` / `listTenantRefs` / `untenantedDataPlane` / `requestDataPlane` / `workerDataPlane` / `resolveTenantRef` — see [Tenant Data Planes](../sdk-reference/tenant-data-planes.md)).
- Default runtime role is `all` (API + workers colocated). Starts a worker pool when background work is detected (events, flows with triggers/schedules, eventHandlers, jobs).
- Registers process-level handlers for `uncaughtException` / `unhandledRejection` and graceful `SIGINT` / `SIGTERM` shutdown: `/ready` answers 503 at once, HTTP drains (after `PLUMBUS_SHUTDOWN_DRAIN_DELAY_MS`, default 0), workers stop claiming and every running flow step gets the remaining time (each execution is then released for another worker), `onShutdown` from `app/server.ts` runs, then queues and the database close — all within `PLUMBUS_SHUTDOWN_TIMEOUT_MS` (default 10000). See [Graceful shutdown](../../packages/plumbus-core/instructions/deployment.md#graceful-shutdown).
- Exposes `GET /health` and `GET /ready`.
- Registers `GET /api/jobs/:jobId` for async job status polling.

Set `TRUST_PROXY=true` (or a specific IP/CIDR string) when running behind a load balancer so Fastify trusts `X-Forwarded-*` headers.

Set `PLUMBUS_RUNTIME_ROLE=api` to run API-only (no worker pool). Run `plumbus worker` in a separate process. See [Workers and Queues](../architecture/workers-and-queues.md).

---

### plumbus worker

Start a dedicated worker process for background queues, flows, and jobs. Used in split deployments alongside `PLUMBUS_RUNTIME_ROLE=api`.

```bash
plumbus worker start [options]   # default subcommand
plumbus worker status [options]
```

#### Modules that cannot load

Every command reads the modules under `app/`. When one fails to import, what it exports is missing: a capability has no route, an entity has no table. `plumbus start`, `dev`, `worker` and `mcp serve` therefore stop (core 0.9.0-beta.35+). The error names the file, the class of the error and where it happened. The message is left out, because it can contain a secret; `PLUMBUS_DISCOVERY_ERROR_DETAILS=true` shows it during development.

Set `PLUMBUS_STRICT_DISCOVERY=false` to run without such modules instead; each is then reported on stderr with the same details. The other commands (`generate`, `migrate` and so on) always skip and report. An `app/server.ts` that cannot load stops every command that uses it, whatever the setting: it holds the access checks, the idempotency store and the [spending limits](../ai/spending-limits.md).

#### `plumbus worker start`

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `--health-port <port>` | `string` | — | **Required** unless `PLUMBUS_WORKER_HEALTH_PORT` is set. Health and metrics HTTP port. No default listen port is assumed. |
| `-H, --host <host>` | `string` | `0.0.0.0` | Health server bind host |

Exposes:

| Endpoint | Purpose |
|----------|---------|
| `GET /health` | Liveness |
| `GET /ready` | Readiness (database connected) |
| `GET /metrics` | Prometheus-format metrics |

Does **not** start the main Fastify API. Requires the same `app/`, `config/`, database, and Redis configuration as the API process.

Loads `app/server.ts`. Its `onBoot` runs once before the worker pool starts; `onRoutesRegistered` is **not** called in a worker process (it is for HTTP concerns), so put process setup the workers need in `onBoot`. Its `onCapabilityError` fires in this process for failed flow steps, jobs, and event handlers (`source` `'flow'`, `'job'`, `'event'`). See [Configuration](../sdk-reference/configuration.md#oncapabilityerror-hook).

On `SIGTERM` / `SIGINT` the worker turns `/ready` to 503, stops claiming, gives the running flow step the rest of `PLUMBUS_SHUTDOWN_TIMEOUT_MS` (then releases its execution for another worker), runs `onShutdown` from `app/server.ts`, closes queues and the database, and closes the health server last.

#### `plumbus worker status`

Static configuration summary (does not connect to running workers).

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `--json` | `boolean` | `false` | Output JSON |

Reports `runtimeRole`, `needsWorkerPool`, `queueBackend`, `queueDurable`, `components` (dispatcher/eventWorker/jobWorker/flowRunner/scheduler/flowStepConsumer flags), and resource counts.

Worker processes expose Prometheus-style metrics at `GET /metrics` on the health port (outbox depth, delivery counters, flow step duration, capability duration).

---

### plumbus events

Operational commands for the event outbox and dead-letter queue.

```bash
plumbus events status [options]
plumbus events dead-letter list [options]
plumbus events dead-letter retry <id>
plumbus events dead-letter resolve <id> [--note <text>] [--actor <name>] [--tenant <ref>]
plumbus events dead-letter resolve-all [filters] [--tenant <ref> | --all-tenants]
plumbus events replay <eventId> [options]
```

#### `plumbus events status`

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `--json` | `boolean` | `false` | Output JSON |

Reports `outboxPending`, `deadLetterCount`, `oldestPendingAt`, `queueBackend`, and `queueDepths` (Redis only: events/flows/jobs pending+processing counts).

#### `plumbus events dead-letter list`

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `--limit <n>` | `string` | `20` | Max rows (per plane) |
| `--json` | `boolean` | `false` | Output JSON (with `plane` on each row when tenant planes are read) |
| `--tenant <ref>` | `string` | — | Read one tenant plane instead of the pool's database |
| `--all-tenants` | `boolean` | `false` | Read every plane `listTenantRefs` lists |

Tenant planes are reached through the `dataPlaneResolver` (and, for `--all-tenants`, `listTenantRefs`) that `app/server.ts` exports, one plane at a time; the command says so and stops when they are missing.

#### `plumbus events dead-letter retry <id>`

Re-publish a dead-letter row to the events queue for reprocessing, then mark the row resolved (`metadata.resolution = 'retried'`; core 0.9.0-beta.15). A delivery that fails again writes a new dead letter.

#### `plumbus events dead-letter resolve <id>` (core 0.9.0-beta.15)

Mark a dead-letter row resolved without re-publishing it (`metadata.resolution = 'discarded'`, with `--note` and `--actor`, default `cli`). Fails when no unresolved row has that id. `--tenant <ref>` resolves a row on that tenant plane (core 0.9.0-beta.16). Framework retention deletes resolved rows once `frameworkRetention.eventDeadLetter` is on and their period has passed; `list` shows `resolved=<resolution>` on them.

#### `plumbus events dead-letter resolve-all` (core 0.9.0-beta.16)

Settle a pile of dead letters nobody will redeliver: every unresolved row matching the filters is marked `discarded`, oldest first, a thousand rows a statement until none is left, on the pool's database, one tenant plane (`--tenant <ref>`) or every listed plane (`--all-tenants`). Prints how many rows each database had.

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `--event-type <type>` | `string` | — | Only rows of this event type |
| `--consumer <id>` | `string` | — | Only rows of this consumer |
| `--before <iso-date>` | `string` | — | Only rows that failed before this instant |
| `--every` | `boolean` | `false` | Required when no filter is given: every unresolved row |
| `--note <text>` / `--actor <name>` | `string` | — / `cli` | Kept on each row |
| `--tenant <ref>` / `--all-tenants` | | | As for `list` |

The same from code: `resolveEventDeadLetters(db, { eventType?, consumerId?, failedBefore?, limit? }, { actor, resolution?, note? })` (returns the number marked; call again while it equals `limit`, default 1000).

#### `plumbus events replay <eventId>`

Re-dispatch an outbox event to the queue.

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `--from <date>` | `string` | — | Bulk replay: re-dispatch up to 100 dispatched events from ISO date (batches queue publishes via `publishMany` when `--consumer` is omitted) |
| `--consumer <id>` | `string` | — | Clear idempotency for this consumer before replay (single event or bulk `--from`; in bulk mode, clears idempotency and publishes sequentially per event so a mid-replay publish failure preserves idempotency for unattempted rows) |

---

### plumbus compile-flows

Compile `app/flows` `defineFlow` modules into signed FlowDefinition JSON. Condition expressions and step IO mappings are hoisted into digested bindings. Recompiling an identical flow yields the same `definitionDigest`.

`createServer` and `createWorkerPool` reload that directory on boot (or `compiledFlowsDirectory` / an explicit `compiledRegistry`). A tampered file whose stored digest no longer matches is refused. An empty or missing default directory leaves live TypeScript flows on.

The directory's top level is exactly this build's definitions: each run replaces what an earlier run left there (another version of a flow, a removed flow), and each top-level definition is its flow's **current** version, the one new executions start on. Two versions of one flow at the top level are refused at load.

**Keeping earlier releases' definitions** (core 0.9.0-beta.12+). An execution started by an earlier release is pinned to that release's version; if the new build no longer ships it, a worker of the new build cannot run it. `--retain <dir...>` takes the compiled-flows directories of earlier builds (their top level and their own `retained/`) and writes every definition this build does not ship to `<out>/retained/`, digest-checked. Retained definitions load for the executions pinned to them only; a new execution never starts on one, whatever the file names. A definition this build ships under the same id and version must be identical (same digest): a changed flow needs a new `version`. Without `--retain`, `retained/` is emptied.

```bash
plumbus compile-flows [--out .plumbus/compiled-flows] [--retain <dir...>] [--json]
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `-o, --out <dir>` | `string` | `.plumbus/compiled-flows` | Output directory (project-relative) |
| `--retain <dir...>` | `string[]` | none | Earlier builds' compiled-flows directories; definitions this build does not ship go to `<out>/retained/` |
| `--json` | `boolean` | `false` | Machine-readable `flows` and `retained`: id, version, digest, path |

### plumbus flow

Flow scaffolding and dead-letter operations.

```bash
plumbus flow new <name> [options]
plumbus flow schedule list [options]
plumbus flow schedule sync [--apply --expected-revision <revision> [--allow-remove <flows>]]
plumbus flow dead-letter list [options]
plumbus flow dead-letter retry <executionId> [--actor <id>] [--in-place]
```

#### `plumbus flow schedule list`

List scheduled flows, merging code-defined `schedule.cron` values with runtime rows from `flow_schedules` (`next_run_at`, `last_run_at`, `enabled`).

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `--json` | `boolean` | `false` | Output JSON (`{ "schedules": [...] }`) |

Human output includes `synced=false` when a registered flow has no persisted schedule row. Startup seeds only the initial schedule set; later additions need explicit sync. `synced=true` means a row exists, not that the definition matches. JSON includes revision/removal/timezone and cron drift metadata when available; persisted rows show `next` and `last` timestamps when present.

#### `plumbus flow schedule sync`

Preview additions, definition changes, removals, and the current revision using the complete intended flow registry. Apply the reviewed result with `--apply --expected-revision <revision>`; a changed revision rejects a stale plan. Use one deployment owner. Reconciliation preserves operator-disabled schedules, tombstones removed definitions, and records superseded overdue ticks. Review legacy database overrides before adoption. When `app/server.ts` exports `dataPlaneResolver` (it takes precedence over `schedulePlanes`, as in the worker) or `schedulePlanes`, the command reconciles the planes the worker schedules on: the pool when a flow is scheduled on `spine`, plus each tenant the matching list returns (the `listTenantRefs` export with `dataPlaneResolver`, `schedulePlanes.listTenantRefs` otherwise; a tenant the worker only resolved for claimed work is not reconciled). With `dataPlaneResolver` but no `listTenantRefs`, the command fails when any scheduled flow is on `tenants` (the default when `schedule.plane` is unset); export `listTenantRefs`. Tenant-plane changes carry `tenantRef`, the revision covers all planes, and apply is atomic per plane (re-run a fresh preview to converge after a partial failure). See the [upgrade guide](../upgrading-stabilization.md#schedules).

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `--apply` | `boolean` | `false` | Apply the previewed changes |
| `--expected-revision <revision>` | `string` | — | Revision from the preview; required with `--apply` |
| `--allow-remove <flows>` | `string` | — | Comma-separated flow names whose schedules `--apply` may tombstone, or `'*'` (quoted) for any (0.8.6+; 0.9.0-beta.13+ on the beta line) |

Guards against an incomplete registry (0.8.6+; 0.9.0-beta.13+ on the beta line):

- Every module under `app/flows/` must import. A module that throws on import fails the command and names the file, instead of being skipped (its schedule would otherwise look removed). Test files (`*.test.*`, `*.spec.*`, `__tests__/`) are not imported.
- Preview and apply print each removal to stderr; stdout stays JSON. Approve intended removals with `--allow-remove` (names or `'*'`); a preview marks covered removals `(approved)`.
- By default an unapproved removal still applies and logs a warning naming the flows. Set `PLUMBUS_SCHEDULE_REQUIRE_REMOVAL_APPROVAL=true` to make `--apply` refuse it instead: the error names the flows and nothing is written.

#### `plumbus flow dead-letter list`

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `--limit <n>` | `string` | `20` | Max rows |
| `--json` | `boolean` | `false` | Output JSON |

#### `plumbus flow dead-letter retry <executionId>`

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `--actor <id>` | `string` | `$USER`, else `operator` | Operator recorded on the dead letter (`replayedBy`, or `retriedBy` with `--in-place`) |
| `--in-place` | `boolean` | `false` | Reset the dead-lettered execution instead of replaying it |

By default, create and return a new replay execution at the failed step after an operator fix. The source stays terminal and the dead letter records `replayedBy`. Replay validates the original caller snapshot and current definition, and the replay keeps the source's compiled-definition pin; repeated requests reuse the recorded replay ID. Effects must remain idempotent.

`--in-place` resets the same execution from `failed` to `created` at the failed step (`retryDeadLetteredFlow`) and records `retriedBy`. A dead letter is retried in place at most once, and never after it was replayed.

The command works on the boot database only; an execution placed on a tenant plane (a host
exporting `dataPlaneResolver`) is retried from the host's own operator capability with
`retryDeadLetteredFlow(planeDb, id, opts, { spineDb })`, which also publishes the spine hint
the worker needs — see [Tenant Data Planes](../sdk-reference/tenant-data-planes.md).

---

### plumbus doctor

Check environment readiness — Node.js version, PostgreSQL, Redis, configuration, dependencies.

```bash
plumbus doctor [options]
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `--json` | `boolean` | `false` | Output in JSON format |

`plumbus doctor` loads app configuration and discovers app resources once per invocation, sharing the resolved config and discovered resources across all diagnostic checks.

Checks performed:
- Node.js version (22.12+ on 22.x, 24.x, or 26+)
- `@plumbus/core` installed
- `@plumbus/ui` version and bundled dependency versions (next, react)
- `ui-dependencies` (warning only, never a failure, when the app declares a package `@plumbus/ui` supplies, pnpm does not hoist one, or the lockfile holds two versions of one; same check as `plumbus ui deps`)
- `package.json` exists and valid
- `app.config.ts` exists
- PostgreSQL reachable
- `postgresql-extensions` (only when entities declare trigram indexes: warns when an extension they need, such as `pg_trgm`, is not installed)
- Redis reachable
- App directory structure
- Generated agent wiring freshness (warns when generated Copilot, Cursor, `AGENTS.md`, or `CLAUDE.md` files predate the current template version)
- Legacy artifacts detection (stale `generated/`, `middleware.ts`, API proxy route)
- `mcp.agents` (warn if `@plumbus/mcp` is installed but `mcp.agents` is empty)
- `mcp.no-public-tools` (fail if any capability is both `exposeAs: ['mcp']` and `access.public: true`)
- `mcp.skill-files` (warn if generated skill files drift from current MCP-exposed capabilities)

When stale wiring is detected, doctor recommends the safest follow-up command:

- `plumbus init` for missing wiring
- `plumbus init --patch` for patchable generated wiring
- `plumbus init --force` for old or unmanaged files that cannot be safely patched

---

### plumbus upgrade

Migrate legacy artifacts and report version status after a framework upgrade. Detects stale files from previous Plumbus versions (e.g. `generated/` folder, `middleware.ts`, legacy API proxy route) and migrates them to the current layout.

```bash
plumbus upgrade [options]
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `--dry-run` | `boolean` | `false` | Show what would be migrated without making changes |

Migrations performed:
- Move `generated/*.ts` → `lib/` + `hooks/` (delete `generated/` when empty)
- Rename `middleware.ts` → `proxy.ts` and fix the exported function name
- Delete `app/api/plumbus/[...path]/route.ts` (API proxy removed)
- Rewrite `@/generated/` imports in all `.ts`/`.tsx` files
- Report current `@plumbus/ui` version and bundled dependency versions

---

### plumbus generate

Generate core derived artifacts from capability and entity definitions.

```bash
plumbus generate [options]
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `--json` | `boolean` | `false` | Output in JSON format |

Generates:
- `.plumbus/generated/capability-types.ts` — `Input`/`Output` types for each capability + `CapabilityName` union
- `.plumbus/generated/openapi.json` — OpenAPI 3.1.0 for convention routes of `exposeAs: ['api']` capabilities (event handlers omitted); GET query parameters, POST bodies, and `{ data }`-wrapped 200 responses come from each capability's Zod schemas. Nullable fields use JSON Schema 2020-12 type arrays (`type: ["string", "null"]`), matching `@plumbus/api` `--openapi-version 3.1.0`
- `.plumbus/generated/manifest.json`
- `.plumbus/generated/entity-types.ts` — typed interfaces for all entities and a `DataServiceMap` for `ctx.data`
- `.plumbus/generated/plumbus.d.ts` — module augmentation that populates `PlumbusRegistry` with strict types for capability names, event names, flow names, and entity mappings
- `.plumbus/generated/mcp-manifest.json` — MCP tool manifest (only capabilities with `exposeAs: ['mcp']`)
- `.plumbus/generated/skills/<domain>/<kebab-name>.md` — agent skill files per MCP-exposed capability
- `.plumbus/generated/capability-graph.md` — Mermaid capability dependency graph
- `.plumbus/generated/consumers-manifest.json` — registered event consumers snapshot

The generated `plumbus.d.ts` file augments the `PlumbusRegistry` interface from `@plumbus/core`, providing:
- **Strict `ctx.data` access** — only defined entities autocomplete (e.g., `ctx.data.User`)
- **Typed capability names** — `capability` field in flow steps only accepts defined capability names
- **Typed event names** — `trigger.event`, wait step `event`, emit step `event`, and `ctx.events.emit()` only accept defined event names
- **Typed flow names** — `ctx.flows.start()` only accepts defined flow names

The command automatically adds `.plumbus/generated` to your `tsconfig.json`'s `include` array if it's not already present.

In **monorepo mode** (detected via `pnpm-workspace.yaml`), shared type definitions (`entity-types.ts`, `capability-types.ts`, `plumbus.d.ts`) are additionally written to `libs/shared/types/` so both backend and frontend packages can reference them.

Re-running `plumbus generate` deletes leftover `.plumbus/generated/clients/` files from older releases. Typed fetch clients and React hooks come from `plumbus ui generate`.

For frontend-ready modules and scaffolds, use `plumbus ui`.

---

### plumbus mcp

Expose MCP-exposed capabilities to AI agents. Requires `exposeAs: ['mcp']` on capabilities. The CLI reads environment configuration; use `AUTH_SECRET` for Bearer JWT authentication. Application-owned MCP runtime wiring can supply `mcp.agents` for opaque agent tokens. See [MCP overview](../mcp/overview.md).

```bash
plumbus mcp serve [--stdio] [--http] [--port <port>] [--host <host>]
                  [--allowed-host <host>]... [--allowed-origin <origin>]...
                  [--max-sessions-per-principal <n>] [--filter-anonymous-discovery]
                  [--no-structured-output]
plumbus mcp generate
plumbus mcp list-tools
```

`--http` requires `--port` or `PLUMBUS_MCP_PORT`. No default listen port is assumed.

| Subcommand | Description |
|------------|-------------|
| `serve` | Start MCP server; default transport is stdio when `--http` is omitted |
| `serve --http` | Streamable HTTP on `/mcp`; discovery at `GET /mcp/discovery` |
| `serve --no-structured-output` | Do not publish tools' `outputSchema` or return `structuredContent` (or `PLUMBUS_MCP_STRUCTURED_OUTPUT=false`). See [Structured results](../mcp/expose-a-capability.md#structured-results) |
| `generate` | Write `mcp-manifest.json` and skill files under `.plumbus/generated/` |
| `list-tools` | Print MCP tool names and descriptions from current app contracts |

HTTP hardening flags (each also read from an environment variable when the flag is absent; lists are repeatable or comma-separated). All are optional — without them the server behaves as before except that it refuses DNS-rebinding requests from browsers (see below):

| Flag | Environment variable | Meaning |
|------|----------------------|---------|
| `--allowed-host <host>` | `PLUMBUS_MCP_ALLOWED_HOSTS` | `Host` values `/mcp`, `/mcp/discovery` and the OAuth metadata routes answer, enforced for every client once set. `host`, `host:port`, or `*.example.com` (any subdomain). Without it, only a same-origin browser request for an unknown name over loopback (the DNS-rebinding attack) is refused; other clients are served on any `Host`. Set it when a same-machine reverse proxy forwards a public `Host` to a browser UI. |
| `--allowed-origin <origin>` | `PLUMBUS_MCP_ALLOWED_ORIGINS` | Once set, browser `Origin`s other than same-origin and these are refused (including `null`). |
| `--max-sessions-per-principal <n>` | `PLUMBUS_MCP_MAX_SESSIONS_PER_PRINCIPAL` | Fair share of stateful sessions per principal, applied only when the server is at capacity (default 32). |
| `--filter-anonymous-discovery` | `PLUMBUS_MCP_FILTER_ANONYMOUS_DISCOVERY=true` | Without OAuth, anonymous `GET /mcp/discovery` lists only the tools an anonymous caller may invoke instead of every tool. The variable accepts only `true` or `false`. Needs `@plumbus/mcp` with `MCP_REQUEST_GUARD_VERSION` 3 or later; with an older runtime, startup fails with an upgrade hint. |
| — | `PLUMBUS_MCP_HOST_CHECK=strict` | Refuse unrecognized `Host` names for every client (read by `@plumbus/mcp` itself). |

These options are read and validated only with `--http`; they never affect stdio. With `--http`, invalid values stop startup, and so does a flag or variable that is set but empty (`PLUMBUS_MCP_ALLOWED_HOSTS=""`) — it is an error, never "unset". If the installed `@plumbus/mcp` predates the guard (no `MCP_REQUEST_GUARD_VERSION` export) and any of these options is given, startup fails with an upgrade hint instead of silently ignoring them; without options it starts and warns that the runtime has no Host/Origin guard. A newer `@plumbus/mcp` reads the `PLUMBUS_MCP_*` variables itself, so they also work with an older CLI. See [MCP transports](../mcp/transports.md#host-and-origin-validation-dns-rebinding).

HTTP auth uses `Authorization: Bearer <token>`. With an agent-map adapter, stdio auth uses `PLUMBUS_MCP_TOKEN`; JWT authentication requires an Authorization header.

`serve` respects `PLUMBUS_ENV`, then `NODE_ENV` (default: `development`). Outside development, startup requires configured agents or an explicit `AUTH_SECRET` with at least 32 characters excluding surrounding whitespace; known development placeholders are rejected. In development, missing credentials allow anonymous calls only and never authenticate placeholder-signed JWTs. See [MCP authentication](../mcp/agent-authentication.md#cli-environment-and-credentials).

---

### plumbus ui generate

Generate frontend-facing UI modules from discovered capabilities and flows.

```bash
plumbus ui generate [options]
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `--out-dir <path>` | `string` | auto-detected `frontend/` | Output directory. Auto-detects `frontend/` (monorepo frontend, an existing `frontend/` folder, or `web`/`client`/`app` with `tsconfig.json`). Required when none of those exist — there is no last-resort write to `.plumbus/generated/ui`. |
| `--base-url <url>` | `string` | `""` | Prefix for generated API calls |
| `--auth-provider <provider>` | `string` | `jwt` | Auth provider used by generated auth helpers |
| `--token-key <key>` | `string` | — | Storage key for generated auth helpers |
| `--multi-tenant` | `boolean` | `false` | Include tenant helpers in auth module |
| `--include-jsdoc` | `boolean` | `false` | Emit JSDoc comments in generated modules |
| `--split-locale-bundles` | `boolean` | `false` | Emit per-locale message bundles under `i18n/locales/` (default: single `i18n/messages.ts`) |
| `--server-locale-cookie` | `boolean` | `false` | Resolve locale from the `plumbus-ui-locale` cookie in `i18n/request.ts` (dynamic rendering; not compatible with `output: 'export'`) |
| `--lazy-locales` | `boolean` | `false` | Bundle only the default locale with the client and load another when it is shown (implies `--split-locale-bundles`). A layout that passes a non-default `initialLocale` must also pass `initialMessages` |
| `--server-messages` | `boolean` | `false` | Keep message catalogs out of the browser bundle: the root layout passes the active locale's catalog as `initialMessages`; other locales load when the reader switches (implies `--split-locale-bundles`). Core 0.8.5+ with `@plumbus/ui` 0.9.1+; core 0.9.0-beta.13+ with `@plumbus/ui` 0.10.0-beta.5+ on the beta line |
| `--split-client` | `boolean` | `false` | One module per endpoint (`lib/client/*.ts`) and per hook (`hooks/generated/*.ts`) behind the same `lib/client.ts` / `hooks/hooks.ts` imports; the folders are marked side-effect free, so a page bundles only what it calls. Core 0.8.5+ with `@plumbus/ui` 0.9.1+; core 0.9.0-beta.13+ with `@plumbus/ui` 0.10.0-beta.5+ on the beta line |
| `--dedupe-queries` | `boolean` | `false` | Concurrent identical `kind: 'query'` calls (both GET and POST-with-body) share one request in the browser (never during server rendering); each caller gets its own copy. Sharing is partitioned by the caller's credentials (the bearer `Authorization` header, or the session's CSRF token from `loadSession()`), and a change of credentials drops every running request from the share, so a call made after an account switch never receives a response sent as the previous account. Calls with an `AbortSignal` share via ref-counted cancellation (aborting one caller rejects only that caller; the underlying fetch aborts only when every caller aborts), and only mutations (`action` / `job`, uploads included, or flow starts) clear in-flight shared queries, when they are sent and again once their answer was read, refused or lost, so later reads go to the server. Core 0.8.5+ with `@plumbus/ui` 0.9.1+; core 0.9.0-beta.13+ with `@plumbus/ui` 0.10.0-beta.5+ on the beta line (`AbortSignal` sharing from `0.10.0-beta.10+`, POST `kind: 'query'` sharing from `0.10.0-beta.11+`) |
| `--query-cache-ttl <ms>` | `number` | `0` | Opt-in browser-only cache (ms, non-negative integer) for successful `kind: 'query'` answers, GET and POST alike (at most 256 entries, least recently used dropped first; copied when stored and read; kept per credentials like `--dedupe-queries`). Cleared by every mutation, flow start and change of credentials and by `clearQueryCache()`; an answer requested before or during a change is never kept. Not used during server rendering |
| `--skip-locale-parity` | `boolean` | `false` | Skip translation coverage check before generating i18n (warns and continues; not recommended for CI) |
| `--json` | `boolean` | `false` | Output in JSON format |

Generates:
- `lib/client.ts` — typed fetch clients for capabilities with `exposeAs: ['api']` and flow triggers with an explicit `startPath` (event handlers omitted; with `--split-client`: a barrel over `lib/client/*.ts`)
- `hooks/hooks.ts` — React hooks for those same HTTP-exposed capabilities
- `lib/auth.ts` — frontend auth helpers
- `lib/form-hints.ts` — extracted form metadata from those HTTP-exposed capability schemas
- `i18n/*` — messages, zero-Zod config (`isLocale`, `localeDir`) + separate `schema/locale.ts` (`localeSchema`), typed keys, `TranslatedText` brand, `global.ts` AppConfig, catalog-typed `useTranslations` (`t`/`markup` → `TranslatedText`), provider, request (when translation definitions exist)

Operator-only capabilities (no `exposeAs: ['api']`) are not given fetch or hook wrappers.

Output goes only to `--out-dir` or a detected frontend directory. `.plumbus/generated/ui` is not used unless you pass `--out-dir` pointing there. It is not a secondary mirror of `frontend/`.

When translations are present, generate runs the same coverage check as `plumbus translation status` and exits non-zero on incomplete locales unless `--skip-locale-parity` is set.

#### Automatic legacy migration

When `plumbus ui generate` (or `plumbus ui nextjs`) detects artifacts from an older generation layout, it **auto-migrates** before writing new files:

| Legacy artifact | Migration |
|-----------------|-----------|
| `generated/client.ts` | Moved → `lib/client.ts` |
| `generated/hooks.ts` | Moved → `hooks/hooks.ts` |
| `generated/auth.ts` | Moved → `lib/auth.ts` |
| `generated/form-hints.ts` | Moved → `lib/form-hints.ts` |
| `middleware.ts` | Renamed → `proxy.ts` (export updated to `proxy`) |
| `app/api/plumbus/[...path]/route.ts` | Deleted (API proxy removed) |
| `@/generated/*` imports in `.ts`/`.tsx` | Rewritten to `@/lib/*` / `@/hooks/*` |

The migration is automatic and prints a summary of changes. Empty `generated/` directories are removed. No action is needed from the developer.

---

### plumbus ui deps

Check that the app takes the packages `@plumbus/ui` supplies from it: `next`, `react`, `react-dom`, `@types/react`, `@types/react-dom`, `tailwindcss`, `@tailwindcss/postcss`, `typescript` (the installed `@plumbus/ui` names them under `plumbus.provides` in its `package.json`).

```bash
plumbus ui deps [--json]
```

It fails (exit 1) when:
- the root `package.json` or a `pnpm-workspace.yaml` member declares one of them: the app's own copy stays behind when a Plumbus upgrade moves the framework's, security fixes included;
- with pnpm, one of them is not matched by `publicHoistPattern` (`pnpm-workspace.yaml` or `.npmrc`), so the app cannot import it;
- `pnpm-lock.yaml` holds more than one version of one of them, so two copies of Next or React could reach one build.

An app without `@plumbus/ui` passes. Nothing runs it for you: it is an on-demand check, and `plumbus doctor` only warns on the same findings.

---

### plumbus ui nextjs

Scaffold a Next.js frontend app wired to generated Plumbus UI modules.

```bash
plumbus ui nextjs [output-dir] [options]
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `--app-name <name>` | `string` | current directory name | App display name |
| `--api-base-url <url>` | `string` | — | **Required** unless `NEXT_PUBLIC_API_BASE_URL` or `API_BASE_URL` is set. Absolute `http:` or `https:` API base URL. No default port is assumed. |
| `--base-url <url>` | `string` | `""` | Base URL used by generated client module |
| `--auth-provider <provider>` | `string` | `jwt` | Auth provider used by generated auth helpers |
| `--token-key <key>` | `string` | — | Storage key for generated auth helpers |
| `--multi-tenant` | `boolean` | `false` | Include tenant helpers in auth module |
| `--include-jsdoc` | `boolean` | `false` | Emit JSDoc comments in generated modules |
| `--no-auth` | `boolean` | `false` | Disable auth wiring in the scaffold |
| `--force` | `boolean` | `false` | Overwrite existing scaffold files (page.tsx, layout.tsx, etc.) |
| `--json` | `boolean` | `false` | Output in JSON format |

This command scaffolds the Next.js project structure and writes the generated UI modules into their proper locations within the output directory (`lib/client.ts`, `hooks/hooks.ts`, `lib/auth.ts`, `lib/form-hints.ts`). After scaffolding, run `plumbus ui generate` any time capabilities change — it auto-detects the frontend and regenerates the modules in place. The scaffold generates `proxy.ts` (Next.js 16+ convention) instead of the deprecated `middleware.ts`, and only generates login/signup pages (when auth is enabled) — it does not generate per-capability pages.

#### Scaffold Overwrite Protection

**Scaffold files (page.tsx, layout.tsx, globals.css, login, signup, etc.) are never overwritten if they already exist on disk.** Only contract-derived module files (`lib/client.ts`, `hooks/hooks.ts`, `lib/auth.ts`, `lib/form-hints.ts`, i18n files) are regenerated unconditionally.

If existing scaffold files are detected, the command prints a warning listing the skipped files. To force overwrite all scaffold files, pass `--force`:

```bash
plumbus ui nextjs --force        # overwrites everything, including custom pages
```

This prevents accidental destruction of custom frontend code when re-running the scaffold command.

---

### plumbus ui e2e

Scaffold Vitest + Playwright E2E test files by scanning frontend pages that use `ActionPanel`.

```bash
plumbus ui e2e [output-dir] [options]
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `--frontend-dir <dir>` | `string` | `frontend` | Frontend directory to scan |
| `--base-url <url>` | `string` | — | **Required** unless `E2E_BASE_URL` is set. Frontend base URL written into generated config. No default frontend port is assumed. |

Default output directory: `<frontend-dir>/e2e`. Run the generated suite with `plumbus e2e --config <frontend-dir>/e2e/vitest.config.e2e.ts`.

---

### plumbus browser-extension scaffold

Scaffold a WXT Chrome/Firefox extension that calls your Plumbus API with bearer tokens in `browser.storage.local`.

```bash
plumbus browser-extension scaffold [output-dir] [options]
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `--app-name <name>` | `string` | inferred from nearest `package.json` | Extension display name |
| `--api-base-url <url>` | `string` | — | **Required.** Absolute `http:` or `https:` API base URL |
| `--browser <target>` | `string` | `both` | `chrome`, `firefox`, or `both` — limits which `dev:*` / `build:*` / `zip:*` scripts are written to `package.json` |
| `--force` | `boolean` | `false` | Overwrite existing scaffold shell files |
| `--json` | `boolean` | `false` | Machine-readable result on stdout |

**Requires** `pnpm add @plumbus/ui @plumbus/browser-extension` in the app. Emits:

- Shell files (`wxt.config.ts`, `entrypoints/`, `src/auth-store.ts`, `src/invoke.ts`, …) — overwrite-protected unless `--force`
- `src/client/api.ts` — always regenerated from capabilities (absolute URLs)
- `wxt.config.ts` uses a `manifest` function so Firefox (Manifest V2) gets the API origin in `permissions` and Chrome (MV3) in `host_permissions`

See `node_modules/@plumbus/browser-extension/instructions/browser-extension.md` for auth, CORS, and access-policy prerequisites.

---

### Scaffolding Commands

```bash
plumbus capability new <name> [options]
plumbus flow new <name> [options]      # also: plumbus flow dead-letter (see above)
plumbus entity new <name>
plumbus event new <name>               # also: plumbus events status/dead-letter/replay (see above)
plumbus prompt new <name>
```

| Command | Options | Description |
|---------|---------|-------------|
| `capability new` | `--kind <type>`, `--domain <name>` | Scaffold a capability |
| `flow new` | `--domain <name>` | Scaffold a flow |
| `entity new` | — | Scaffold an entity |
| `event new` | — | Scaffold an event |
| `prompt new` | — | Scaffold a prompt |

---

### plumbus verify

Run governance rules against the application and report violations.

```bash
plumbus verify [options]
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `--json` | `boolean` | `false` | Output in JSON format |

Evaluates rules across categories:
- **Security** — access policies, tenant isolation, encryption
- **Architecture** — excessive effects, flow complexity, non-canonical capability references, direct capability handler imports (source scan under `app/capabilities/`)
- **Privacy** — field classification, PII in logs, data retention
- **AI** — explainability, excessive usage, cost controls

The source scan uses the current working directory as the app root (same as `plumbus generate`).

---

### plumbus certify

Run compliance profile assessment against built-in profiles.

```bash
plumbus certify policy <name> [options]
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `--json` | `boolean` | `false` | Output in JSON format |

Policy names: `pci_dss`, `gdpr`, `soc2`, `hipaa`, `internal_security_baseline`.

```bash
plumbus certify policy soc2
plumbus certify policy gdpr --json
```

---

### plumbus api

Partner API contract tooling. Requires `@plumbus/api` installed (`pnpm add @plumbus/api`). Uses `api.yaml` in the project root by default (`--manifest` overrides).

```bash
plumbus api validate [--manifest <path>] [--json] [--fail-on-governance] [--no-fail-on-security]
plumbus api generate openapi --out <file> [--format json|yaml] [--manifest <path>]
plumbus api generate docs --out <dir> [--manifest <path>]
plumbus api diff --against <file> [--manifest <path>] [--json]
plumbus api test-fixtures validate [--json]
```

| Subcommand | Exit code | Description |
|------------|-----------|-------------|
| `validate` | 1 on findings | Manifest, policy, path params, fixtures, security config, and advisory API governance |
| `generate openapi` | — | Write OpenAPI JSON or YAML |
| `generate docs` | — | Write Markdown API docs |
| `diff` | 1 on breaking changes | Compare current OpenAPI to a published spec |
| `test-fixtures validate` | 1 on findings | Validate fixture files against capability schemas |

`validate` always prints security-config findings (`manifest.security.*`) and includes them under `security` in `--json` output. Since 0.9, error-severity security findings fail the command (exit 1); `severity: "warning"` findings never fail. Pass `--no-fail-on-security` to report them without failing: a notice then says so (on stderr with `--json`) and the JSON carries `securityFailsCommand: false`. `--fail-on-security` is still accepted and does nothing (it is the default). In `--json` output `ok` always matches the exit code: `ok: true` exactly when the command exits 0, counting `--fail-on-governance` and `--no-fail-on-security`. `--fail-on-governance` makes advisory governance signals fail the same way.

---

### plumbus payments

Checks and setup for the optional [`@plumbus/payments`](../payments/README.md) add-on. The command loads `app/payments/index.ts` (or `.js`), which must export `payments` (the `createPayments()` result) as a named or default export. Core does not depend on the add-on.

```bash
plumbus payments doctor [--live] [--webhook-url <url>] [--fail-on-warning] [--json]
plumbus payments webhooks setup --url <url> [--json]
plumbus payments catalog sync [--json]
plumbus payments catalog check [--json]
```

| Subcommand | Exit code | What it does |
|---|---|---|
| `doctor` | 1 on error findings (or warnings with `--fail-on-warning`) | Prints config findings (provider rules, advice). With `--live`, also asks the provider: key mode vs `NODE_ENV`, Connect/Accounts v2 access (only when the config has sellers), webhook destinations (existence, URL, sources, events, API version), and, with `billing` configured, whether the provider's catalog matches it |
| `webhooks setup` | 0 | Creates the provider's webhook destinations for `--url` (what the config needs: without sellers, Stripe gets one destination for the platform's own events) and prints each signing secret once. Existing destinations get any events a newer release needs; one that cannot be fixed in place (Stripe cannot change where a destination takes events from) is replaced by a new one, and `doctor --live` says which old one to delete |
| `catalog sync` | 0 | Creates or updates the provider's products, prices, entitlement features, and usage meters so they match `billing` in the payments config, and prints what changed and the price ids. Safe to run on every deploy. A changed price becomes a new provider price; existing subscribers keep theirs |
| `catalog check` | 1 when the catalog differs | Read-only: lists what `catalog sync` would change. Use it in CI |

`--webhook-url` is the public URL of the payments webhook route (default path `/payments/webhooks/<provider>`). See [docs/payments/webhooks.md](../payments/webhooks.md).

---

### plumbus voice build

```bash
plumbus voice build --out-dir .plumbus/voice-build
```

Compiles the explicit voice runtime, provider registry, voice definitions and app
config into ESM JavaScript without executing them. The default output directory is
`.plumbus/voice-build` and must be empty. Use `voice worker --compiled <directory>`
to skip TypeScript loading. See [worker footprint](../voice/worker-footprint.md) for
required scoped resources, import rewriting, packaging limits and migration.

### plumbus voice worker

Join a LiveKit room as the realtime voice agent. Requires `@plumbus/voice` and `@plumbus/voice-livekit` (`pnpm add @plumbus/voice @plumbus/voice-livekit`).

```bash
plumbus voice worker [--room <room>] [--voice <name>] [--compiled <directory>]
```

| Option | Type | Description |
|--------|------|-------------|
| `--room <room>` | `string` | LiveKit room to join (dev: typically a session id) |
| `--voice <name>` | `string` | Voice definition name |
| `--compiled <directory>` | `string` | Use output from `voice build` without TypeScript loading |

Environment variables: `VOICE_AGENT_ENABLED=false` disables the worker; `VOICE_AGENT_ROOM` is used when `--room` is omitted. See [Voice](../voice/README.md).

---

### plumbus migrate

Database migration commands. **All schema changes must go through the framework — never use manual SQL DDL.**

```bash
plumbus migrate generate [options]   # Generate migration SQL from entity diffs (programmatic)
plumbus migrate new <name> [--no-transaction]   # Empty hand-written SQL migration in the journal
plumbus migrate apply [options]      # Apply pending migrations
plumbus migrate reconcile [options]  # Backfill migration history when schema is already in sync
plumbus migrate push [options]       # Push schema directly to DB (no migration files)
plumbus migrate rollback [options]   # Rollback last migration
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `--json` | `boolean` | `false` | Output in JSON format |
| `--create-db` | `boolean` | `false` | Create database if it doesn't exist (apply/push only). Does **not** create owner/runtime roles — that is `provisionDataPlane`. |
| `--database <name>` | `string` | config `database.database` | Named Postgres database to open (apply / push / rollback / reconcile). Uses `openDataPlaneConnection`. Connect as the tenant **owner** role. |
| `--dry-run` | `boolean` | `false` | Preview migrations that reconcile would mark applied (`reconcile` only) |
| `--lock-timeout <ms>` | `number` | `PLUMBUS_MIGRATION_LOCK_TIMEOUT_MS`, else `5000` | `lock_timeout` for every migration statement (`apply` only); `0` waits forever |
| `--lock-retries <n>` | `number` | `PLUMBUS_MIGRATION_LOCK_RETRIES`, else `3` | Retries of a migration whose statement hit the lock timeout (`apply` only) |

**Workflow:**

1. Define entities in `app/entities/` using `defineEntity()`
2. `plumbus migrate generate` — compares entity schemas against previous snapshot, writes SQL to `drizzle/`
3. `plumbus migrate apply` — executes pending migration files. For a database-per-tenant host, apply the same `drizzle/` folder to each tenant database: `plumbus migrate apply --database <name>` (config user must be the owner). Programmatic: `applyDataPlaneMigrations`. See [Tenant data planes](../sdk-reference/tenant-data-planes.md).
4. If schema already exists but migration history is missing: `plumbus migrate reconcile` — verifies the live DB already matches the current Plumbus schema, then backfills `__drizzle_migrations` without executing DDL

   On `migrate apply` / `migrate reconcile`, Plumbus automatically copies any rows from legacy `public.__drizzle_migrations` into `drizzle.__drizzle_migrations` when that legacy table exists (idempotent by hash). If the legacy table is absent — typical for fresh installs that never tracked migrations in `public` — adoption is skipped. Use the copy step after moving migration tracking from `public` into the `drizzle` schema.
5. What entities cannot declare (extensions, triggers, indexes on framework tables, table storage settings): `plumbus migrate new <name> [--no-transaction]` writes an empty SQL file registered in the journal after every entry; write its SQL and `apply` runs it in order. The next `generate` does not repeat or undo it. See [data layer › hand-written migrations](../sdk-reference/data-layer.md#hand-written-migrations-plumbus-migrate-new-core-090-beta17).
6. For rapid dev: `plumbus migrate push` — diffs schemas against live DB and applies changes directly (no files)

**Never run `drizzle-kit` manually** — the framework wraps it programmatically via the `drizzle-kit/api`.

**Framework-managed tables:**

Plumbus manages 21 internal tables: `audit_records`, `event_outbox`, `event_idempotency`, `event_dead_letter`, `flow_executions`, `flow_dead_letter`, `flow_schedules`, `flow_schedule_ticks`, `flow_start_intents`, `job_executions`, `documents`, `document_chunks`, plus the durable dispatch and approval tables `execution_state`, `step_execution`, `wait_state`, `terminal_state`, `dispatch_outbox`, `side_effect_log`, `human_task`, `approval_request`, `approval_decision`. **Do not create these tables manually** — they are included in generated migrations automatically.

**What `migrate push` covers:** `public` and the framework's own schema (`core_plumbus`), which it creates when it is missing (core 0.9.0-beta.35+). In `public`, a table that no entity defines counts as removed. In the framework's schema, tables the framework does not define are left alone, and no schema is ever dropped. A push that fails exits with status 1.

**Generating against a database that is already in use:** when the configured database has framework tables that the migration history does not create, `migrate generate` keeps them in the migration as `CREATE TABLE IF NOT EXISTS` (core 0.9.0-beta.35+). The migration then works on that database and on an empty one. Earlier releases left those tables out, so the migration failed everywhere else.

**Schema drift detection:**

Both `migrate apply` and `migrate push` run a preflight check before executing. If a framework-managed table already exists in the database (e.g. from manual creation), the command fails with a drift report listing the conflicting tables and recovery steps.

For `migrate apply`, the preflight detects when a pending migration would `CREATE TABLE` (without `IF NOT EXISTS`) for an already-existing framework table. For `migrate push`, the preflight compares existing framework table structures against the expected schema and reports column, type, or nullability mismatches.

`migrate reconcile` is the safe adoption path for the specific case where the schema is already correct and only the migration history is missing. It refuses to write history if the live database still differs from the current Plumbus schema.

**Recovery from drift:**

If you see a drift error, you have two options:
1. **Run `plumbus migrate reconcile`** if the live database already matches the current Plumbus schema and you only need to adopt the existing migration history.
2. **Fix or drop the conflicting tables** and then re-run `plumbus migrate apply` or `plumbus migrate push`.

**PostgreSQL extensions (`pg_trgm`):**

When an entity declares a trigram index (`gin_trgm_ops` or `gist_trgm_ops`), `plumbus migrate generate` prepends `CREATE EXTENSION IF NOT EXISTS "pg_trgm";` (with a statement breakpoint) to migrations creating that index, and `plumbus migrate push` creates the extension before such an index (core 0.9.0-beta.36+). On managed PostgreSQL instances where the migration role lacks privileges to create extensions, pre-install `pg_trgm` with a privileged role and ensure its schema is on `search_path`.

**Concurrent runs:**

`migrate apply`, `reconcile`, `rollback` and the `apply` preflight take a session advisory lock on the database they migrate (`MIGRATION_ADVISORY_LOCK_KEY`), held on one reserved connection for the whole run. A second run on the same database (another pod, a migrate Job, a developer) prints `Another migration run holds this database; waiting for it to finish...` to stderr, waits, then reads the history the first run wrote and applies only what is still pending. A run that crashes releases the lock with its connection. Locks are per database, so tenant databases migrate in parallel. `drizzle.__drizzle_migrations` also has a unique index on `hash` (`__drizzle_migrations_hash_key`); the first run on a core 0.9.0-beta.1+ install removes duplicate history rows left by earlier unlocked races (keeping the oldest row of each hash, so the set of applied migrations is unchanged) before adding it. Two journal entries whose SQL is byte-identical have one hash and are recorded, and applied, once.

A waiting run polls for the lock every 250 ms rather than blocking, so it never holds the open transaction a `CREATE INDEX CONCURRENTLY` in the running migration would wait for.

**Lock timeout and non-transactional migrations (core 0.9.0-beta.13+):**

Each migration statement runs under `lock_timeout` (5 s by default). A DDL statement that cannot get its table lock in time fails instead of queueing every query on that table behind it; the migration is rolled back and retried with a doubling delay, and after the last retry `apply` fails with `MigrationLockTimeoutError` and the migration stays pending. Each retry prints `Migration "<tag>" statement <n> timed out waiting for a table lock; retry <i>/<n> in <ms> ms` to stderr.

A migration file whose leading comment block has the line `-- plumbus:no-transaction` runs its statements one at a time outside a transaction, which is how an index is built with `CREATE INDEX CONCURRENTLY`. It is recorded only after its last statement; a failure leaves it pending and the next run starts it from the top, so its statements must be re-runnable (`IF NOT EXISTS`). Indexes a failed concurrent build left invalid are dropped, and the migration is never recorded while the database holds an invalid index (`MigrationInvalidIndexError`). See [Data layer: non-transactional migrations](../sdk-reference/data-layer.md#non-transactional-migrations-create-index-concurrently).

**Statement-level diagnostics:**

When `migrate apply` fails during SQL execution, the error message includes the migration tag, statement index, and a SQL preview to pinpoint the exact failing statement. SQL failure, schema-drift refusal, invalid database selection, connection failure, and database-creation failure set a nonzero process exit status in both text and `--json` modes. Open connections are closed before exit, so shell scripts can stop on failure. A missing `drizzle/` directory remains a successful no-op with a warning.

**Rollback is history-only:**

`plumbus migrate rollback` removes the newest row from `drizzle.__drizzle_migrations`, which makes `plumbus migrate apply` run that migration again. It does **not** revert schema changes — Drizzle generates no down-migrations, so tables, columns, and indexes created by the migration stay in place. Drop or restore them manually when the schema itself must change. The command warns about this, and `--json` output includes `"schemaReverted": false` alongside the migration `tag` and `hash`.

---

### plumbus db

Database lifecycle management.

```bash
plumbus db create [options]   # Create the application database
plumbus db reset [options]    # Drop, recreate, and apply migrations
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `--json` | `boolean` | `false` | Output in JSON format |
| `--test` | `boolean` | `false` | Also create/reset the test database (`<dbname>_test`) |

---

### plumbus rag ingest

Ingest documents into the RAG vector store.

```bash
plumbus rag ingest <path> [options]
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `--source <name>` | `string` | — | Source identifier |
| `--tenant-id <id>` | `string` | — | Tenant scope |
| `--classification <level>` | `string` | — | Data classification |
| `--json` | `boolean` | `false` | Output in JSON format |

---

### plumbus agent

AI agent brief and sync commands.

```bash
plumbus agent brief <resource> <name> [--json]   # Generate brief for a resource
plumbus agent sync                               # Sync all agent briefs
```

| Command | Options | Description |
|---------|---------|-------------|
| `agent brief` | `--json` | Generate brief for a capability, entity, flow, event, or prompt |
| `agent sync` | — | Sync all agent briefs (no options) |

Resources: `capability`, `entity`, `flow`, `event`, `prompt`.

### plumbus test

Run tests using vitest, provided by the framework. Consumer apps should use this instead of installing vitest directly.

```bash
plumbus test                    # Run all tests once (vitest run)
plumbus test --watch            # Watch mode
plumbus test --config <path>    # Custom vitest config
plumbus test --all              # Run unit tests, then e2e (skips e2e if unit tests fail)
```

All arguments are forwarded to vitest after Plumbus normalizes the invocation for consumer apps. If you pass only options such as `--config`, Plumbus still runs Vitest in single-run mode by prepending `run`. When the config path matches an E2E config such as `frontend/e2e/vitest.config.e2e.ts`, Plumbus also adds `--configLoader runner` automatically so browser configs load correctly without a direct Vitest install in the app.

For browser suites:

```bash
plumbus e2e
plumbus e2e --config frontend/e2e/vitest.config.e2e.ts
plumbus test --config frontend/e2e/vitest.config.e2e.ts
```

---

### plumbus e2e

Run Playwright browser E2E suites via Vitest. Auto-starts the Next.js frontend dev server unless `--skip-server` is set.

```bash
plumbus e2e [options]
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `--frontend-dir <dir>` | `string` | `frontend` | Frontend package directory |
| `--port <port>` | `string` | — | **Required** unless `PLUMBUS_E2E_PORT` is set (or `--skip-server` with `--base-url`). Port for the auto-started dev server. No default listen port is assumed. |
| `--base-url <url>` | `string` | — | Base URL (skips auto server when set) |
| `--config <path>` | `string` | auto-detected | Vitest E2E config path |
| `--skip-server` | `boolean` | `false` | Do not start the frontend dev server |
| `--prod` | `boolean` | `false` | Run `next start` against a prebuilt `.next` directory instead of `next dev` (recommended in CI) |

Config discovery (first match wins): `frontend/e2e/vitest.config.e2e.ts`, `e2e/vitest.config.e2e.ts`, `vitest.config.e2e.ts`. When the server is started automatically, the runner waits up to 60s and sets `E2E_BASE_URL`.

**Server lifecycle safety (0.6.17+).** The auto-started dev server is resource-bounded and orphan-proof:

- **Port preflight** — if something already listens on the port (usually an orphaned server from a previous interrupted run, or another checkout's run), the command fails fast with cleanup guidance instead of silently testing against the wrong server.
- **Heap cap** — the server is spawned with `NODE_OPTIONS=--max-old-space-size=4096` (not applied when the caller already sets a `--max-old-space-size`). A runaway dev-server compile crashes the run loudly instead of exhausting machine memory.
- **Signal cleanup** — Ctrl-C / SIGTERM / SIGHUP on the CLI kills the detached server process group before exiting (previously the detached group never received the terminal's signal and survived as an immortal orphan).
- **Orphan watchdog** — a tiny detached watchdog reaps the server group if the CLI process disappears without cleanup (SIGKILL, crash, killed session): SIGTERM first, SIGKILL after a 5 s grace. It exits by itself once the server group is gone and never interferes with a normal shutdown.
- **Server output (0.7.9+)** — the server's stderr is relayed as `[frontend]` lines; its stdout (Next's per-request log) is read and discarded. Before 0.7.9 stdout was never read, so the server froze for the rest of the run once about 80 KB of request lines filled the pipe.

---

### plumbus seed

Run seed files from `app/seeds/` to populate the database with initial data.

```bash
plumbus seed                    # Run all seed files
plumbus seed --file <name>      # Run a specific seed file
plumbus seed --json             # Output in JSON format
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `--file <name>` | `string` | — | Run a specific seed file by name |
| `--json` | `boolean` | `false` | Output in JSON format |

**Seed file convention:**

Seed files live in `app/seeds/` and are executed in alphabetical order. Each file must export a `default` or named `seed` async function:

```ts
import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';

export default async function (db: PostgresJsDatabase, schemas: Record<string, unknown>) {
  // Insert initial data using Drizzle
  await db.execute(sql`INSERT INTO ...`);
}
```

The function receives the connected Drizzle `db` instance and the collected entity `schemas` (Drizzle table objects).

---

### plumbus translation

Manage translation catalogs. Catalogs live in `app/translations/<name>.translation.ts` and are registered through `defineTranslation`.

```bash
plumbus translation new <name>
plumbus translation export [options]
plumbus translation import [options]
plumbus translation status [options]
```

#### `plumbus translation new <name>`

Scaffold a new translation catalog at `app/translations/<name>.translation.ts` populated with the default locale.

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `--locale-folders` | `boolean` | `false` | Scaffold per-locale message files under `en/` and `he/` with a thin assembler |

With `--locale-folders`, creates:

```
app/translations/
  en/<name>.messages.ts
  he/<name>.messages.ts
  <name>.translation.ts   # imports en + he, calls defineTranslation()
```

#### `plumbus translation export`

Export the current catalog state for handoff to external translators.

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `--format <format>` | `string` | `json` | Output format: `json` or `xliff` |
| `--locale <locale>` | `string` | — | Export only this locale (default: all locales) |
| `--out-dir <path>` | `string` | `.plumbus/translations` | Output directory |

Writes one file per `<locale>` (or per namespace when XLIFF) under the chosen directory.

#### `plumbus translation import`

Import a finished translation file back into the catalog. Provide exactly one of `--file` or `--dir`.

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `--format <format>` | `string` | `json` | Source format: `json` or `xliff` |
| `--file <path>` | `string` | — | Import a single file |
| `--dir <path>` | `string` | — | Import all files from a directory |

Untranslated keys are preserved; the importer never overwrites with empty strings.

#### `plumbus translation status`

Report translation coverage. Exits non-zero when any locale is incomplete — wire it into CI to catch missing translations before release. The same coverage check runs by default during `plumbus ui generate` (unless `--skip-locale-parity`).

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `--json` | `boolean` | `false` | Output as JSON for CI integration |

---

### plumbus run

Run application-defined command scripts from `app/commands/`. This lets consumer apps create custom CLI operations (user setup, data migration, cleanup tasks) using the framework's infrastructure (config, DB connection, password hashing, etc.).

```bash
plumbus run <script>                        # Run a command script
plumbus run <script> -- --arg1 value1       # Pass arguments to the script
plumbus run <script> --json                 # Output in JSON format
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `--json` | `boolean` | `false` | Output in JSON format |

**Command file convention:**

Command files live in `app/commands/` and are `.ts` or `.js` files. Each file must export a `default` or named `run` async function:

```ts
import { hashPassword } from "@plumbus/core";
import { randomBytes } from "node:crypto";

export default async function (ctx: { db: any; sql: any; args: string[] }) {
  // ctx.sql — raw postgres.js tagged-template connection
  // ctx.db  — Drizzle PostgresJsDatabase instance (or null if DB unavailable)
  // ctx.args — pass-through CLI arguments after --

  const password = randomBytes(24).toString("base64url");
  const hash = await hashPassword(password);

  await ctx.sql`INSERT INTO "user" (id, email, password_hash) VALUES (gen_random_uuid(), 'admin@example.com', ${hash})`;

  console.log(`Password: ${password}`);
}
```

**Example usage:**

```bash
# List available commands
plumbus run nonexistent  # Shows available command names

# Run a setup script with arguments
plumbus run setup-admin -- --email admin@company.com
```

## Generated-file safety

Project/resource scaffold names and provider/compliance identifiers reject executable syntax and path separators before generation. Translation export locale/namespace names and MCP skill names must be single safe path segments. Shared scaffold writers contain generated relative paths within their output root, reject traversal and existing symlinks (including dangling links), and create protected scaffold files exclusively to avoid overwriting a file created after an existence check. All shared CLI writes refuse symlink targets. Run code generation in a project tree controlled by the operator; concurrent hostile replacement of parent directories is outside the portable Node filesystem contract.


## Core 0.8 operational changes

- `plumbus flow schedule sync`: preview changes from the complete deployment manifest; apply with `--apply --expected-revision <revision>`. Preserve operator-disabled schedules and review legacy overrides.
- `plumbus flow dead-letter retry <executionId> [--actor <id>] [--in-place]`: return a new replay execution ID at the failed step (the source remains terminal); `--in-place` resets the same execution instead.
- `plumbus init --patch --agent all`: refresh wiring v21. `--inline` embeds core instruction files.

See [the cutover guide](../upgrading-stabilization.md) before activating new workers or reconciling schedules.
