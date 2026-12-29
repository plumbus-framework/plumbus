# Defining knowledge sources

## `defineKnowledgeSource`

Turns a `KnowledgeProvider` into a named, frozen `KnowledgeSourceDefinition` for the registry.

```ts
import { defineKnowledgeSource, staticBlocks } from '@plumbus/knowledge-base';

export const helpKb = defineKnowledgeSource({
  name: 'help-kb',              // required: lowercase kebab-case
  description: 'In-product help', // optional: docs / codegen
  domain: 'help',                 // optional: grouping label (not enforced)
  provider: staticBlocks({ ... }),
  ranker: myCustomRanker,         // optional: default scopeSpecificityRanker
});
```

Register:

```ts
import { createKnowledgeRegistry } from '@plumbus/knowledge-base';

export const knowledgeRegistry = createKnowledgeRegistry({
  sources: [helpKb, productKb],
});
```

Runtime access:

```ts
const source = knowledgeRegistry.get('help-kb');
const text = await source.getBlock(ctx, { audience: 'user', locale: 'en' }, {
  maxTokens: 800,
  query: 'optional for RAG', // forwarded to provider getBlock opts
});
const hits = await source.search(ctx, 'billing', scope, { topK: 10 });
const tools = await source.getTools(ctx, scope);
```

## Field reference

| Field | Required | Notes |
|-------|----------|-------|
| `name` | yes | `^[a-z][a-z0-9]*(-[a-z0-9]+)*$` — e.g. `help-kb`, not `Help_KB` |
| `provider` | yes | Must implement `getBlock` |
| `description` | no | Human-readable; not used at runtime |
| `domain` | no | Convention for grouping sources in app code |
| `ranker` | no | `(blocks, scope) => blocks`; default `scopeSpecificityRanker`. **Registry wiring:** `createKnowledgeRegistry` passes `def.ranker` into each `getBlock` call when the provider does not supply an explicit per-call ranker. A provider-level ranker on `staticBlocks({ ranker })` wins over the source-level ranker (ranked exactly once). |

## Validation behavior

Failures throw `knowledge.define_invalid`:

- Empty or missing `name`
- Name not kebab-case
- Provider missing `getBlock`

On success the definition is **deep-frozen** (`Object.freeze` recursively).

**Tier-1-only warning:** If the provider has neither `getTools` nor `search`, a **one-time** `console.warn` per source name notes tier 1 only. Not an error.

**Registry validation:** Duplicate `name` in `createKnowledgeRegistry` throws `knowledge.duplicate_source`. Unknown name on `get()` throws `knowledge.source_not_found`.

**Registry freezing:** `createKnowledgeRegistry` deep-freezes definitions and the registry. No runtime add/remove/merge — build a new registry at boot (or in tests via `createTestRegistry`). See [README.md → Registry freezing](./README.md#registry-freezing-and-composition).

## Static vs dynamic contracts

| Provider style | When scope is validated | When content loads |
|----------------|-------------------------|-------------------|
| **Static** (`staticBlocks`) | At factory time (blocks listed upfront) | At factory time |
| **Dynamic** (`documentCollection`, `ragCorpus`, `capabilityBacked`) | At `getBlock` / `search` time | Lazy (per call or memoized) |

Static and document-collection providers index blocks in a 3-dimension scope index (`tenantId`, `locale`, `audience`, with wildcard slots) and treat block scopes as immutable after registration/load. Narrowing or revoking a block's scope in place fails closed immediately on visited buckets, while widening or reassigning a block to a different tenant/locale/audience requires creating a new provider (or reloading the document collection on TTL expiry). Under the default `scopeSpecificityRanker`, matching blocks are ranked and packed directly into `maxTokens`. When a custom `ranker` is provided, providers pass request-local shallow copies of matching `ScoredBlock` objects and the request `scope` (including cloned `scope.custom`) so in-place mutations inside a ranker cannot contaminate other requests or tenants. Other dynamic providers apply scope when resolving (RAG via `filter`, capabilities via `buildInput`).

## Rankers and packing

### `scopeSpecificityRanker` and `filterBlocksByScope`

Both are exported from `@plumbus/knowledge-base`.

**`filterBlocksByScope`** keeps blocks whose scope matches the request:

- For each of `audience`, `locale`, `tenantId`: if the block sets the field, it must equal the request; if unset on the block, any request value matches.
- For `custom`: every key on the block's `custom` must exist on the request with the same value (`requested.custom?.[key] === value`). Extra keys on the request do not disqualify a block.

**`scopeSpecificityRanker`** runs `filterBlocksByScope`, then sorts by:

1. **Specificity score** — count of "matching dimensions": each of `audience` / `locale` / `tenantId` where both sides are set and equal counts +1; each `custom` key on the block where `requested.custom[key] === value` counts +1. Higher score ranks first.
2. **Tie-break** — higher block `score` wins.

`custom` keys are weighted the same as `audience` (one point per matched key, not weighted by importance).

### `packBlocks` and `estimateTokens`

**`estimateTokens(text)`** — `Math.ceil(text.length / 4)` (character heuristic, not a tokenizer).

**`packBlocks(blocks, maxTokens?)`** — greedy first-fit in **rank order** (input order after ranking):

- Join selected blocks with `\n\n` (each separator costs 1 token in the budget).
- Walk blocks in order; append the next block only if `used + separator + blockTokens <= maxTokens`.
- **Overflow** — remaining blocks are dropped (not truncated mid-block).
- If `maxTokens` is omitted or `<= 0`, concatenates **all** blocks with no limit.

Built-in tier-1 providers call rank → `packBlocks` unless they implement their own packing.

## Ranker override

Default ranker is `scopeSpecificityRanker` as described above.

```ts
import { scopeSpecificityRanker, type ScoredBlock, type KnowledgeScope } from '@plumbus/knowledge-base';

// A ranker only sees `ScoredBlock` fields: { text, score, scope? }.
// Here: start from scope specificity, then boost blocks whose text mentions "important".
function preferImportant(blocks: ScoredBlock[], scope: KnowledgeScope): ScoredBlock[] {
  const ranked = scopeSpecificityRanker(blocks, scope);
  return [...ranked].sort((a, b) => {
    const ai = a.text.toLowerCase().includes('important') ? 1 : 0;
    const bi = b.text.toLowerCase().includes('important') ? 1 : 0;
    return bi - ai;
  });
}

defineKnowledgeSource({
  name: 'featured-help',
  provider: staticBlocks({ blocks: [...], ranker: preferImportant }),
});
```

Source-level `ranker` on `defineKnowledgeSource` applies when the registry calls `getBlock` and the provider did not pass a per-call `ranker` override. Provider-factory rankers (`staticBlocks({ ranker })`, `documentCollection({ ranker })`) take precedence — do not stack both on the same call.

## Custom provider walkthrough

Implement the interface from `@plumbus/knowledge-base`:

```ts
import type { KnowledgeProvider, KnowledgeScope } from '@plumbus/knowledge-base';
import type { ExecutionContext } from '@plumbus/core';

export function cmsPages(opts: { apiUrl: string }): KnowledgeProvider {
  return {
    async getBlock(ctx: ExecutionContext, scope: KnowledgeScope, { maxTokens, query } = {}) {
      const pages = await fetchPages(opts.apiUrl, scope);
      const text = pages.map((p) => p.title + '\n' + p.body).join('\n\n');
      // apply your own token limit if needed
      return text.slice(0, (maxTokens ?? 2000) * 4);
    },
    // omit getTools / search if tier 1 only
  };
}

export const cmsKb = defineKnowledgeSource({
  name: 'cms-pages',
  provider: cmsPages({ apiUrl: process.env.CMS_URL ?? '' }),
});
```

**Rules of thumb:**

- Use `ctx` for request-bound services (`data`, `ai`, `translations`, `auth`).
- Do not mutate global state; memoize inside the factory closure if needed (`documentCollection` pattern).
- Throw `KnowledgeError` with stable codes for expected failures.

## `KnowledgeProvider` shape

```ts
interface KnowledgeProvider {
  getBlock(
    ctx: ExecutionContext,
    scope: KnowledgeScope,
    opts?: { maxTokens?: number; query?: string },
  ): Promise<string>;

  getTools?(ctx: ExecutionContext, scope: KnowledgeScope): Promise<ToolDefinition[]>;

  search?(
    ctx: ExecutionContext,
    query: string,
    scope: KnowledgeScope,
    opts?: { topK?: number },
  ): Promise<SearchResult[]>;
}
```

`getBlock` is mandatory. Optional methods should throw `knowledge.tier_not_supported` if you want callers to detect absence — built-in tier-1-only providers do this consistently.

## Next steps

- Pick a built-in provider: [providers.md](./providers.md)
- Wire chat: [chat-integration.md](./chat-integration.md)
- Test: [testing.md](./testing.md)
