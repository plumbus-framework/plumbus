# Changelog

## Unreleased

### Performance & Reliability

- **Indexed scope lookup for `staticBlocks` and `documentCollection`.** Cached blocks are stored in a 3-dimension `(tenantId, locale, audience)` bucket index with wildcard slots and direct token-budget packing under the default `scopeSpecificityRanker`. Block scopes are treated as immutable after registration/load: narrowing or revoking a block's scope in place fails closed immediately on visited buckets, while widening or reassigning a block to a different tenant/locale/audience requires creating a new provider (or reloading the document collection on TTL expiry). Custom rankers receive request-local shallow copies of matching blocks and the request `scope` (including cloned `scope.custom`) to prevent cross-request contamination.
- **Streaming `translationCatalog` resolution.** Namespace/key entries are precomputed once at factory time using JavaScript object key enumeration order (including ascending integer keys) and resolved lazily per request until `maxTokens` is filled, reading `opts.keyFilter` dynamically per request (preserving `this === opts`) so dynamic, method-based, or replaced filters take effect immediately.
- **Single-pass bucketed `scopeSpecificityRanker`.** Avoids intermediate object allocations and skips sorting buckets already in descending score order.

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
