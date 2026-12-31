# Changelog


## 0.4.0-beta.3 — 2026-12-30 — indexed scopes

Peer ranges unchanged. No migration.

- **Faster:** `staticBlocks` and `documentCollection` look blocks up by tenant, locale and audience; `translationCatalog` stops as soon as `maxTokens` is filled. A scope or key list changed in place is followed on the next request.
- Custom rankers get copies, so a change they make cannot reach another request.

## 0.4.0-beta.2 — 2026-12-14 — main 0.3.1 merge

Peer ranges unchanged. No migration.

- **From main (0.3.1):** picks up `document-collection` enhancements, documentation updates, and memory fixes merged from `main`.
## 0.4.0-beta.1 — 2026-10-26

- **zod 4.** Definitions no longer freeze their zod schemas (lazy properties); output typing for capability-backed providers. Core peer `>=0.9.0-beta.6 <0.10.0`.

## 0.4.0-beta.0 — 2026-10-14 — core 0.9 beta family

### Upgrade boundary

- Beta prerelease of the coordinated core 0.9 family (core 0.9.x, UI 0.10.x, MCP 0.8.x, voice 0.7.x, other add-ons 0.4.x), published under the branch-named npm dist-tag `plumbus-next`. npm `latest` stays on the 0.8 stabilization family (core 0.8.1, UI 0.9.0, MCP 0.7.0, voice 0.6.0, auth 0.3.1, other add-ons 0.3.0).
- The 0.8 numbers went to that stable family on `main`, so the beta line moved up one minor: 0.4.0-beta.0 follows 0.3.0-beta.0 and contains everything in the previous betas plus the stable changes merged from `main` (stable 0.3.0). Install the whole beta family together and follow the [0.9 upgrade notes](../../docs/upgrading-core-0.9.md) and the [stabilization upgrade guide](../../docs/upgrading-stabilization.md).
- Plumbus peers are now `@plumbus/core` `>=0.9.0-beta.0 <0.10.0`; they stay prerelease-inclusive until the family goes stable.

### From main

- **Vitest 5.0.4** test toolchain and the Node floor `^22.12.0 || ^24.0.0 || >=26.0.0` (was `>=20.6.0`), with package instructions and compatibility guidance refreshed for core 0.8 and agent wiring v21 (stable 0.3.0).
- Runs on `@plumbus/core` 0.9.0-beta.0, which also carries the stable core 0.8.0 fixes (PLB-01..PLB-10: event delivery policy, Redis startup and claim/reclaim recovery, flow claim fencing, durable scheduler ticks and schedule definitions, retry deadlines and flow dead letters, durable job publication, configuration overrides and app config files) and core 0.8.1's background-loop fixes (scheduler poll, delayed-wake promoter).

## 0.3.2 — 2026-12-13

### Security

- **`documentCollection` is bounded by default, without breaking existing collections.** New finite defaults: `maxFiles` 100,000 and `maxTotalBytes` 1 GiB (both were unbounded), plus new `maxFileBytes` 64 MiB (larger files are skipped unread), `maxEntries` 1,000,000 (only directories and `*.md` entries count, so `node_modules` / `.git` contents do not use it up) and `maxDepth` 64. These are far above any collection that was usable before; when one is reached a single warning says which default stopped loading and how to raise it. Pass `Number.POSITIVE_INFINITY` to remove a limit.
- **No new throws.** Limit values accepted by 0.3.1 still work: below the minimum (0, negative, fractions below 1, `-Infinity`) clamps to the minimum as before, with a warning. `NaN` now uses the default with a warning (it used to mean unbounded). A negative or `NaN` `ttlMs` keeps reloading on every call, with a warning.
- **Bounded loading.** The walk reads one directory at a time, holding only its directory and `*.md` entry names (bounded by `maxEntries`) to visit them in name order, reads at most 16 files at a time, reserves the byte budget from each file's size before reading, and reads at most `size + 1` bytes, so a file that grows mid-read is skipped.
- **Load order unchanged.** Files are still loaded depth-first in byte order of their names within each directory, as 0.3.1's sorted `readdir` did, so tie-breaking and which documents survive `maxTokens` / `maxFiles` / `maxTotalBytes` are the same as before.
- **Symlink and swap hardening.** Files are opened with `O_NOFOLLOW` and `O_NONBLOCK` (a FIFO named `*.md` no longer hangs the load), and non-regular files are skipped. After each open the path is resolved again and must name the same file (`dev` + `ino`) as the handle; a file whose parent directory was swapped for a symlink around the open is skipped with a warning.
- **Behaviour change: `*.md` symlinks pointing outside `root` are skipped** (0.3.1 read them), with one warning per link. Set `followSymlinksOutsideRoot: true` to restore the 0.3.1 behaviour when every link in `root` is trusted. Broken symlinks are skipped with a warning instead of failing the whole load.

## 0.3.1 — 2026-12-11

Memory bounds for `documentCollection`. No peer range changes.

### Added

- **Opt-in document collection bounds & TTL.** Added optional `maxFiles`, `maxTotalBytes` (both unbounded by default), and `ttlMs` to `documentCollection()`, plus bounded file read concurrency and warning logs when configured caps truncate loaded documents.

## 0.3.0 — Stabilization compatibility family

- Upgrade the framework test toolchain to **Vitest 5.0.4** and require Node 22.12+ on the 22.x line, Node 24.x, or Node 26+.

Requires the coordinated core 0.8 family. Follow the [stabilization upgrade guide](../../docs/upgrading-stabilization.md) and the installed `node_modules/@plumbus/core/instructions/stabilization.md`; update installed Plumbus packages together.

- Update Plumbus peers to `@plumbus/core` `0.8.x`. This minor line makes the compatibility change an explicit upgrade.
- Refresh package instructions and compatibility guidance for core 0.8 and agent wiring v21. Runtime APIs in this add-on are unchanged.

## 0.3.0-beta.0 — 2026-09-11 — core 0.8 beta family

### Upgrade boundary

- Beta prerelease of the coordinated core 0.8 family (core 0.8.x, UI 0.9.x, MCP 0.7.x, voice 0.6.x, other add-ons 0.3.x), published under the branch-named npm dist-tag `plumbus-next` (`latest` stays on the 0.7 family). Previous caret ranges exclude it; install the whole family together and follow the [0.8 upgrade notes](../../docs/upgrading-core-0.9.md). Internal peers use prerelease-inclusive ranges (for example `>=0.8.0-beta.0 <0.9.0`) until the family goes stable.

## 0.2.1 — 2026-09-10

### Fixed

- Publish the corrected package README without the added “Release family” banner, using normal `latest` publication. Runtime behavior and peer dependencies are unchanged from 0.2.0.

## 0.2.0 — 2026-09-10

### Upgrade boundary

- Join the coordinated core 0.7.x release family with updated Plumbus peer dependencies. This is a new minor line so legacy caret updates cannot silently select it. Runtime APIs in this package are unchanged.
- Update all installed Plumbus packages together; packages publish to npm’s default `latest` dist-tag. Read the [security release migration checklist](../../docs/upgrading-security-release.md) and run `plumbus init --patch` for agent wiring v16.

## 0.1.5

### Behavior fixes

- **K13 — Source-level ranker:** Precedence is provider-factory explicit ranker → `defineKnowledgeSource({ ranker })` → default `scopeSpecificityRanker`. Source-level rankers apply when the provider factory omits an explicit ranker.
- **K14 — `mockKnowledgeSource` scope:** Optional `scope` is stored on `KnowledgeSourceDefinition.scope` for test metadata.
- **K15 — Forbidden-import test:** `no-vector-store-imports.test.ts` enforces the thin-adapter boundary in CI.

## 0.1.4

### Changed

- Peer dependency `@plumbus/core` corrected to `0.5.x || 0.6.x` so npm accepts `@plumbus/core` **0.6.x** (`^0.5.0 <0.7.0` only matched 0.5.x under npm semver).

## 0.1.3

### Changed

- Peer dependency `@plumbus/core` widened to `^0.5.0 <0.7.0` for `@plumbus/core` **0.6.x** compatibility.

## 0.1.2

### Changed

- Peer dependency `@plumbus/core` updated to `^0.5.0 <0.6.0` for the **0.5.0** release.

## 0.1.1

### Documentation

- README ecosystem table lists `@plumbus/api` (partner external API add-on).

## 0.1.0 — 2026-05-26

Initial release.

- Three-tier `KnowledgeProvider` interface (`getBlock`, optional `getTools`, optional `search`)
- `defineKnowledgeSource` + `createKnowledgeRegistry`
- Providers: `staticBlocks`, `translationCatalog`, `capabilityBacked`, `documentCollection`, `ragCorpus` (thin `ctx.ai.retrieve` adapter)
- KB-local `ToolDefinition` (not core MCP re-export)
- Scope bridge `scopeToRetrieveFilter`
- `@plumbus/knowledge-base/testing` helpers
- Consumer documentation in `docs/knowledge-base/` (framework, providers, usage patterns, chat/RAG/testing); `instructions/` trimmed to agent-facing recipes
