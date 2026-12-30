# Knowledge providers

Built-in factories return a `KnowledgeProvider`. Compose with `defineKnowledgeSource`, then `createKnowledgeRegistry`.

## Decision guide

```
  Content lives where?
        |
        +-- In code / config ---------> staticBlocks
        +-- In app/translations -------> translationCatalog
        +-- From read-only capability --> capabilityBacked
        +-- Markdown files on disk ----> documentCollection
        +-- Embedded RAG corpus -------> ragCorpus (+ plumbus rag ingest)
```

| Provider | Tier 1 | Tier 2 | Tier 3 | Ranker override |
|----------|:------:|:------:|:------:|:---------------:|
| `staticBlocks` | yes | no | no | yes |
| `translationCatalog` | yes | no | no | n/a |
| `capabilityBacked` | yes | no | no | n/a |
| `documentCollection` | yes | no | no | yes |
| `ragCorpus` | yes | yes | yes | no (vector scores) |

Unsupported tiers throw `knowledge.tier_not_supported`.

---

## `staticBlocks`

**Use when:** Facts are hand-authored and change with deploys, not at runtime.

```ts
import { defineKnowledgeSource, staticBlocks, createKnowledgeRegistry } from '@plumbus/knowledge-base';

const helpKb = defineKnowledgeSource({
  name: 'help-kb',
  provider: staticBlocks({
    blocks: [
      { text: 'Users can pause interviews.', scope: { audience: 'user' } },
      { text: 'Admins can impersonate support.', scope: { audience: 'admin' } },
      { text: 'Default tip when scope is broad.', scope: {} },
    ],
  }),
});

const registry = createKnowledgeRegistry({ sources: [helpKb] });
await registry.get('help-kb').getBlock(ctx, { audience: 'user' }, { maxTokens: 500 });
```

- Unscoped blocks match any request (wildcard).
- Blocks are indexed in an in-memory 3-dimension scope index (`tenantId`, `locale`, `audience`) for O(1) bucket lookup and direct packing under the default `scopeSpecificityRanker`. Block scopes are treated as immutable after registration: narrowing or revoking a block's scope in place fails closed immediately on visited buckets, while widening or reassigning a block to a different tenant/locale/audience requires creating a new provider.
- Order matters as tie-breaker after specificity ranking. `documentCollection` loads files depth-first in byte order of their names within each directory (as in 0.3.1), so a numeric prefix such as `01-` controls which documents come first and survive `maxTokens`, `maxFiles` and `maxTotalBytes`.
- Optional `ranker` on the provider factory replaces default `scopeSpecificityRanker` and receives request-local shallow copies of matching blocks and the request `scope` (including cloned `scope.custom`).
- Optional `ranker` on `defineKnowledgeSource` applies when the registry calls `getBlock` and the provider does not pass a per-call override (provider ranker wins).

---

## `translationCatalog`

**Use when:** Help text already lives in `app/translations` — avoid duplicating strings in KB config.

```ts
import { translationCatalog } from '@plumbus/knowledge-base';
import { helpTranslations } from '../../app/translations/help.translation.js';

const helpKb = defineKnowledgeSource({
  name: 'help-i18n',
  provider: translationCatalog({
    namespaces: ['help'],
    definitions: [helpTranslations], // enumerates keys; values prefer live ctx.translations
    keyFilter: (key) => !key.startsWith('_'),
  }),
});
```

**When to use `definitions` vs `getCatalog`:**

| Approach | Use when |
|----------|----------|
| `definitions: [helpTranslations, …]` | Keys live in normal Plumbus translation files; you want key enumeration at factory time and live `ctx.translations.t()` when the request locale matches the active context locale |
| `keysByNamespace` only | Tests or minimal catalogs without full `TranslationDefinition` objects — you must list keys explicitly |
| `getCatalog: (locale, ctx) => …` | Catalog comes from DB, CMS, or another service; you own the full namespace → key → string map per call |

`namespaces`, `definitions`, `keysByNamespace`, and `getCatalog` are captured at provider creation, while `keyFilter` is evaluated dynamically on each request.

**Default resolution (no `getCatalog`):**

1. Precompute normalized namespace/key entries once at factory time from `definitions` or `keysByNamespace` (preserving JavaScript object key enumeration order, including ascending integer keys).
2. Stream entries per request, reading `opts.keyFilter` dynamically on every call (preserving `this === opts` for method-based filters) so dynamic or replaced filters take effect immediately without rebuilding the provider, and stop resolving once `maxTokens` is filled.
3. If `scope.locale === ctx.translations.locale` → resolve via `ctx.translations.t(key)`.
4. Else → resolve from `definitions` (falling back to `defaultLocale`, or `createTranslationResolver(definitions).t(locale, key)` when a namespace contains `.`).

**Override hook** — bypasses the definitions/resolver path entirely; you must return all namespaces listed in `namespaces`:

```ts
translationCatalog({
  namespaces: ['help'],
  getCatalog: (locale, ctx) => loadCatalogFromDb(locale, ctx),
});
```

Throws `knowledge.translation_unavailable` if namespace or keys are missing.

---

## `capabilityBacked`

**Use when:** Facts are computed from existing read-only business logic.

```ts
import { capabilityBacked } from '@plumbus/knowledge-base';
import { listProductFacts } from '../../capabilities/catalog/list-product-facts.js';

const productKb = defineKnowledgeSource({
  name: 'product-facts',
  provider: capabilityBacked({
    capability: listProductFacts,
    buildInput: (scope) => ({ locale: scope.locale ?? 'en' }),
    format: (output) => output.facts.map((f) => `- ${f}`).join('\n'),
  }),
});
```

**Stricter than chat `capabilityContext`:** rejects capabilities with **any** `data`, `events`, or `external` effects, or `ai !== false`. A cap may work in chat but fail here — by design (knowledge must be read-only).

On capability failure, returns JSON `{ error: "..." }` string (does not throw).

---

## `documentCollection`

**Use when:** Content authors maintain markdown under a directory.

```ts
import { documentCollection } from '@plumbus/knowledge-base';

const docsKb = defineKnowledgeSource({
  name: 'help-docs',
  provider: documentCollection({
    root: './content/help',
    frontmatterParser: (raw) => {
      const fm = parseYaml(raw) as Record<string, unknown>;
      return {
        scope: {
          audience: fm.audience as string | undefined,
          locale: fm.locale as string | undefined,
          tenantId: fm.tenantId as string | undefined,
          custom: fm.projectId ? { projectId: String(fm.projectId) } : undefined,
        },
      };
    },
  }),
});
```

Example file `content/help/interviews.md`:

```markdown
---
audience: user
locale: en
---

Interview sessions can be paused and resumed.
```

The **built-in** frontmatter parser recognizes only `audience`, `locale`, and `tenantId` (top-level `KnowledgeScope` fields). Custom `frontmatterParser` callbacks must return `{ scope?: KnowledgeScope; metadata?: Record<string, unknown> }` — plain YAML objects without a `scope` key disable scope filtering.

**Operational notes:**

- **Lazy** first read; cached in an indexed scope cache for provider instance lifetime (or until `ttlMs` expires).
- Concurrent first load is promise-memoized.
- Failed first load clears memo so retry works; TTL reload errors keep the loader unblocked for subsequent retries.
- Block scopes are treated as immutable after load: narrowing or revoking a block's scope in place fails closed immediately on visited buckets, while widening or reassigning a block to a different tenant/locale/audience requires creating a new provider or reloading the document collection on `ttlMs` expiry.
- Custom rankers receive request-local shallow copies of matching blocks and the request `scope` (including cloned `scope.custom`), preventing cross-request contamination.
- **No file watching** — redeploy or recreate registry to pick up edits (or configure `ttlMs`).

**Load limits** (treat `root` as untrusted when other people can write to it):

| Option | Default | Effect |
|--------|---------|--------|
| `maxFiles` | 100,000 | Stops the directory walk once this many documents are loaded. |
| `maxTotalBytes` | 1 GiB | Caps the UTF-8 bytes of all cached documents. The budget is reserved from each file's size before it is read, and loading stops at the first file that does not fit. |
| `maxFileBytes` | 64 MiB | Skips a larger file without reading it, with a warning. |
| `maxEntries` | 1,000,000 | Caps the directories and `*.md` entries visited during the walk. Other files (for example `node_modules` or `.git` contents) do not count. |
| `maxDepth` | 64 | Skips directories deeper than this below `root`. |
| `followSymlinksOutsideRoot` | `false` | Loads `*.md` symlinks whose target is outside `root`. See below. |

Before 0.3.2 there were no load limits. The defaults are set so that no collection that worked before reaches them, while memory stays bounded: a prompt-grounding collection with more than 100,000 documents or a gigabyte of text would already have taken minutes to load and held that gigabyte in memory. When a limit stops or skips loading, one warning says which limit was reached and, for a default, that documents were **not** loaded and how to raise it. Each distinct warning is logged once per provider, not again on TTL reloads. To remove a limit, pass `Number.POSITIVE_INFINITY`.

Values accepted before 0.3.2 never throw. A value below the minimum (below 1, or below 0 for `maxDepth`, including `-Infinity`) is clamped to the minimum, as 0.3.1 did for `maxFiles` and `maxTotalBytes`, and logs a warning. `NaN` uses the default with a warning (0.3.1 read it as unbounded). A negative or `NaN` `ttlMs` keeps its old meaning, reloading on every call, and logs a warning.

**Symlinks outside `root`.** A `*.md` symlink whose target is outside the real path of `root` is skipped, with one warning per link that names it and the option to restore it. In 0.3.1 such links were read. Set `followSymlinksOutsideRoot: true` when every link in `root` is trusted (for example a deploy that links shared documents in from another directory) to load them again. A broken symlink is skipped with a warning (0.3.1 failed the whole load). Symlinked directories are not followed, as before.

The walk reads one directory at a time, holding only its directory and `*.md` entry names (bounded by `maxEntries`) to visit them in name order and reads at most 16 files at a time. Every file is opened before it is measured, and opens use `O_NOFOLLOW` and `O_NONBLOCK`, so a FIFO cannot hang the load. A file that is not a regular file is skipped. Each read takes at most `size + 1` bytes, and a file that grew after it was measured is skipped. Symlinked files are used only when their real path stays inside the real path of `root` (unless `followSymlinksOutsideRoot` is set). Cached document text never exceeds `maxTotalBytes`. A directory swapped for a symlink in the middle of a walk is re-checked by real path before it is entered. Node has no `openat`, so after each file is opened its path is resolved again: the real path must still be inside the real root and must name the same file as the open handle (same `dev` and `ino`). A file that fails either check is skipped with a warning, even if the swap was undone after the open. A hard link inside `root` to a file outside it still passes these checks, because it is the same file. Use a root that only trusted processes can write to.

---

## `ragCorpus`

**Use when:** Content is in a RAG corpus ingested via core (`plumbus rag ingest`).

```ts
import { ragCorpus } from '@plumbus/knowledge-base';

const helpRagKb = defineKnowledgeSource({
  name: 'help-rag',
  provider: ragCorpus({
    corpus: 'help-docs-v1',
    topK: 5,
    minScore: 0.7,
    mapScope: (scope) => ({
      audience: scope.audience,
      locale: scope.locale,
    }),
    queryStrategy: 'fromOpts', // query comes from getBlock opts / chat queryFromTurn
  }),
});
```

**Tier 3 — direct search:**

```ts
const hits = await registry.get('help-rag').search(ctx, 'how to pause interview', {
  audience: 'user',
  locale: 'en',
});
```

**Tier 2 — tools (not executed by chat):**

```ts
const tools = await registry.get('help-rag').getTools(ctx, scope);
// [{ name: 'searchCorpus_help-docs-v1', inputSchema, handler }, ...]
```

`queryStrategy`:

| Value | Query source |
|-------|----------------|
| `'fromOpts'` (default) | `getBlock(..., { query })` or chat `queryFromTurn` |
| `'scopeAsQuery'` | Joins scope fields into a string |
| `(scope) => string` | Custom |

Empty query → tier 1 returns `''` (no retrieve call).

See [rag-via-core.md](./rag-via-core.md) for ingest and filter mapping.

---

## `capabilityBacked` vs chat `capabilityContext`

| Check | `capabilityBacked` | chat `capabilityContext` |
|-------|------------------|-------------------------|
| `data` effects | reject | reject |
| `events` effects | reject | reject |
| `external` effects | reject | allowed |
| `ai` effects | must be `false` | not checked |

---

## Tier 2 tool definitions

KB exports **KB-local** `ToolDefinition` (not core MCP types). Definitions exist for custom agent hosts and future chat versions; `@plumbus/chat` does not invoke them at the block tier today.
