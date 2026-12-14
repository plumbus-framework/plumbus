# RFC: Entity Index Methods, Partial Indexes, and Full-Text Search

- **Status:** Implemented
- **Tracking issue:** `plumbus-framework/plumbus#113`
- **Package:** `@plumbus/core`
- **Rollout:** Two separate PRs — **Stage 1** (index methods, operator classes, structured partial indexes) followed by **Stage 2** (declarative full-text search via `searchVectors` + `textSearch`)

---

## 1. Problem Statement

Plumbus requires applications to manage all schema changes through `defineEntity()` and `plumbus migrate generate` / `plumbus migrate push`, and explicitly forbids ad-hoc SQL DDL. Today, however, entity indexes are limited to plain B-tree indexes:

- `EntityIndexDefinition` (`src/types/entity.ts`) only accepts `{ columns: string[]; unique?: boolean }`.
- `generateDrizzleSchema()` (`src/data/schema-generator.ts`) only emits default B-tree `index()` / `uniqueIndex()`.
- `Repository.findMany()` / `count()` / `aggregate()` expose `search: { columns, term }`, which compiles to `ILIKE '%term%'` OR'ed across columns (`src/data/repository.ts`). B-tree indexes cannot accelerate leading-wildcard `ILIKE`.
- Hand-appending DDL to migration files breaks `plumbus migrate push` (which diffs the live database against `collectSchemas()`) and leaves indexes/columns untracked by future `migrate generate` runs.

This same gap also blocks two other common PostgreSQL patterns Plumbus already supports at the contract level:
1. **GIN indexes on `field.json()` (`jsonb`) columns.**
2. **Partial unique indexes for soft-deleted entities** (`WHERE deleted_at IS NULL`).

---

## 2. Design Principles & Non-Goals

- **Contract-first, no raw SQL on entities:** Both Stage 1 and Stage 2 use structured, allowlisted declarations validated at `defineEntity()` time.
- **Zero leakage:** Synthetic indexing details must never leak into `Record` / `CreateInput` / `UpdateInput` types, `SELECT *`, `.returning()`, or audit logs.
- **Security by default:** `encrypted: true` fields must be rejected from text/trigram indexes and search vectors (indexing AES-256-GCM ciphertext is useless and silently broken).
- **Test-harness parity:** Stage 1 requires zero changes to `createTestContext()`. Stage 2 defines exact, deterministic in-memory semantics and documents where it intentionally approximates PostgreSQL.

### Explicit Non-Goals (v1)
- No generic raw-SQL `generated` field kind on `defineEntity()`.
- No arbitrary raw-SQL `where` strings on indexes.
- No raw `to_tsquery` or prefix matching in `textSearch` (use Stage 1 `gin_trgm_ops` with `search` for substring/typeahead).
- No `CREATE INDEX CONCURRENTLY` orchestration in v1 (documented operational trade-off).
- No custom PostgreSQL text-search dictionaries (`CREATE TEXT SEARCH CONFIGURATION`) in v1.

---

## 3. Stage 1 — Index Methods, Operator Classes & Structured Partial Indexes

Stage 1 unlocks trigram indexing for existing `search` (`ILIKE`) queries with zero query-API changes, plus JSONB GIN indexes and soft-delete partial indexes.

### 3.1 Entity Contract (`src/types/entity.ts`)

```ts
export const IndexMethod = {
  btree: 'btree',
  gin: 'gin',
  gist: 'gist',
  hash: 'hash',
} as const;
export type IndexMethod = (typeof IndexMethod)[keyof typeof IndexMethod];

/** Closed allowlist of PostgreSQL operator classes validated at defineEntity() time. */
export const IndexOpClass = {
  // Trigram (requires pg_trgm extension)
  gin_trgm_ops: 'gin_trgm_ops',
  gist_trgm_ops: 'gist_trgm_ops',
  // JSONB (built-in)
  jsonb_ops: 'jsonb_ops',
  jsonb_path_ops: 'jsonb_path_ops',
  // Prefix / pattern B-tree (built-in)
  text_pattern_ops: 'text_pattern_ops',
  varchar_pattern_ops: 'varchar_pattern_ops',
} as const;
export type IndexOpClass = (typeof IndexOpClass)[keyof typeof IndexOpClass];

export interface IndexColumnSpec {
  column: string;
  opclass?: IndexOpClass;
}

/**
 * Structured partial-index predicate (no raw SQL strings).
 * Each key is an entity field (or auto-field such as `deletedAt`).
 * - `null` emits `"col" IS NULL`
 * - `{ isNotNull: true }` emits `"col" IS NOT NULL`
 * - primitive value emits `"col" = <literal>`
 */
export type IndexWhereValue = string | number | boolean | null | { isNotNull: true };
export type IndexWherePredicate = Record<string, IndexWhereValue>;

export interface EntityIndexDefinition {
  /** Column names or per-column `{ column, opclass }` entries. */
  columns: Array<string | IndexColumnSpec>;
  unique?: boolean;
  /** Default: 'btree'. */
  method?: IndexMethod;
  /**
   * Shorthand opclass applied to every column in `columns` that does not specify
   * its own `opclass`. Useful for `{ columns: ['title', 'body'], method: 'gin', opclass: 'gin_trgm_ops' }`.
   */
  opclass?: IndexOpClass;
  /** Optional structured WHERE predicate for partial indexes (e.g. `{ deletedAt: null }`). */
  where?: IndexWherePredicate;
  /** Optional explicit index name (auto-disambiguated when omitted). */
  name?: string;
}
```

### 3.2 Validation Rules (`src/define/defineEntity.ts`)

1. All referenced columns in `columns` and `where` must exist on `entity.fields` (or be framework auto-columns: `tenantId` when `tenantScoped`, `createdAt`, `updatedAt`).
2. `unique: true` is only valid with `method: 'btree'` (or omitted) — PostgreSQL does not support unique `gin`, `gist`, or `hash` indexes.
3. `method` and `opclass` must be compatible:
   - `gin_trgm_ops` → `method: 'gin'`, field type `string` or `enum`
   - `gist_trgm_ops` → `method: 'gist'`, field type `string` or `enum`
   - `jsonb_ops` / `jsonb_path_ops` → `method: 'gin'`, field type `json`
   - `text_pattern_ops` / `varchar_pattern_ops` → `method: 'btree'` (or omitted), field type `string` or `enum`
4. **Reject `encrypted: true` fields** on any index using `gin_trgm_ops`, `gist_trgm_ops`, `text_pattern_ops`, or `varchar_pattern_ops`.
5. `where` values must match the target field's type (e.g., `boolean` for boolean fields, `null` / `{ isNotNull: true }` for nullable fields).
6. **Index naming & collision prevention:**
   - Plain B-tree indexes without `where` or `opclass` keep the existing `${tableName}_${cols}_idx` name (or verbatim explicit `name`) for 100% backward compatibility with existing snapshots.
   - Non-btree, opclass, or partial indexes embed an 8-char hash of the canonical method/opclass/where spec (including `${name}_${hash8}` when an explicit `name` is provided) so `plumbus migrate push` reliably detects `where` and `opclass` edits and multiple indexes on the same column never collide.
   - Reject duplicate index names and extended index names exceeding PostgreSQL's 63-byte identifier limit, while preserving 0.8.x backward compatibility for legacy plain index shapes.

### 3.3 Extensions (`pg_trgm`) & Operational Safeguards

`drizzle-kit` does not manage `CREATE EXTENSION` in snapshots. When any entity uses `gin_trgm_ops` or `gist_trgm_ops`:
- `plumbus migrate generate` prepends `CREATE EXTENSION IF NOT EXISTS "pg_trgm";` at the top of the generated migration (before any `CREATE INDEX` using the opclass).
- `plumbus migrate push` ensures `CREATE EXTENSION IF NOT EXISTS "pg_trgm";` before invoking `pushSchema()`.
- **Managed Postgres caveat:** If the migration DB role lacks extension-creation privileges (common on RDS, Cloud SQL, Supabase, Neon), surface an explicit, actionable error instructing operators to pre-install `pg_trgm` with a superuser/DBA role (and ensure its schema is on `search_path`).
- `plumbus doctor` checks whether required extensions are installed when entities declare trigram indexes.

### 3.4 Stage 1 Test Checklist

- `defineEntity.test.ts`: method/opclass compatibility matrix, encrypted-field rejection, structured `where` validation, `unique` + non-btree rejection, name collision & 63-byte limit.
- `schema-generator.test.ts`: emits `.using(method, ...)` with `.op(opclass)` and `.where(sql...)`; backward-compatible naming for legacy `string[]` and `{ columns, unique }`.
- `migrate.test.ts` + `framework-migration-rewriter.test.ts`: `CREATE EXTENSION IF NOT EXISTS "pg_trgm";` ordering, idempotent `CREATE INDEX IF NOT EXISTS` wrapping for `USING gin` and `WHERE` clauses.
- Postgres integration test: `EXPLAIN` confirms GIN trigram index scan for `findMany(..., { search })`, partial unique index enforces uniqueness only on non-deleted rows, and `migrate push` is idempotent.

---

## 4. Stage 2 — Full-Text Search (`searchVectors` + `textSearch`)

Stage 2 adds built-in PostgreSQL full-text search (zero extensions required) with weighted columns, relevance ranking, and deterministic in-memory test support.

### 4.1 Key Decisions

| Question | Decision |
|---|---|
| Storage | **GIN expression index only.** No stored `tsvector` column. |
| Index name | `<table>_<vector>_fts_<hash8>` (`hash8` = first 8 hex chars of sha256 of the canonical expression). |
| `config` | Required, from an allowlist of built-in PostgreSQL `regconfig` names; no default, no custom configs in v1. |
| Ranking | `ts_rank`, applied automatically when `textSearch` is active and `orderBy` is omitted. No `rank` pseudo-column. |
| Empty query | Filter and relevance ordering skipped (matches `search.term`). |
| Unknown vector / mode / query > 1024 chars | `DataValidationError`. |
| In-memory tests | `simple`-config tokenization for all configs; no stemming or stop words. |

### 4.2 Why Expression Index Instead of a Stored Generated Column

Probing `drizzle-kit@0.31.9` + `drizzle-orm@0.45` (`generateDrizzleJson`, `generateMigration`, and `pushSchema` diff code) makes the trade-off decisive:

| Concern | GIN expression index | Stored `GENERATED ALWAYS AS … STORED` column |
|---|---|---|
| Row / type leakage | **None** — no column exists on the table. | Leaks into `SELECT *` (`findById`, `findMany`), `.returning()` (`create`/`update`), `getTableColumns` (`findManyFields`), and drift inspection unless stripped everywhere. |
| Adding to existing table | `CREATE INDEX` — no table rewrite. | `ADD COLUMN … STORED` rewrites the entire table under `ACCESS EXCLUSIVE`. |
| Storage | Index only. | Index + second copy of lexemes in heap/TOAST. |
| Changing definition (`migrate generate`) | `DROP INDEX` + `CREATE INDEX`; queries stay functional while rebuilding. | `DROP COLUMN` + `ADD COLUMN` (second rewrite; queries fail while column is absent). |
| Changing definition (`migrate push`) | `drizzle-kit`'s `squashIdxPush` blanks expression text, **cleanly solved by hashing the expression into the index name**. | `drizzle-kit` skips generated-expression edits in push mode; hashing the column name triggers Drizzle's interactive *"created or renamed?"* prompt, breaking non-TTY runs. |
| `ts_rank` cost | Recomputes `to_tsvector` for matched rows (skipped whenever caller passes `orderBy`). | Reads precomputed vector. |

Because Plumbus owns both DDL generation and repository query building, a shared `src/data/search-vector.ts` guarantees the query expression matches the index expression verbatim. A future `storage: 'stored'` option remains backward-compatible without changing the query API.

Two planner rules follow from this choice:
1. **Single expression builder (`src/data/search-vector.ts`)** shared by `schema-generator.ts` and `repository.ts`.
2. **Inline the allowlisted `regconfig` literal** via `sql.raw` (e.g. `'english'::regconfig`), never as a bind parameter — otherwise PostgreSQL generic plans cannot match the expression index. User query text always stays a bind parameter.

### 4.3 Entity Contract (`src/types/entity.ts`)

```ts
/** Built-in PostgreSQL text-search configurations (PG 15+). */
export const SearchConfig = {
  simple: 'simple',
  arabic: 'arabic',
  armenian: 'armenian',
  basque: 'basque',
  catalan: 'catalan',
  danish: 'danish',
  dutch: 'dutch',
  english: 'english',
  finnish: 'finnish',
  french: 'french',
  german: 'german',
  greek: 'greek',
  hindi: 'hindi',
  hungarian: 'hungarian',
  indonesian: 'indonesian',
  irish: 'irish',
  italian: 'italian',
  lithuanian: 'lithuanian',
  nepali: 'nepali',
  norwegian: 'norwegian',
  portuguese: 'portuguese',
  romanian: 'romanian',
  russian: 'russian',
  serbian: 'serbian',
  spanish: 'spanish',
  swedish: 'swedish',
  tamil: 'tamil',
  turkish: 'turkish',
  yiddish: 'yiddish',
} as const;
export type SearchConfig = (typeof SearchConfig)[keyof typeof SearchConfig];

export type SearchWeight = 'A' | 'B' | 'C' | 'D';

export interface SearchVectorColumn {
  field: string;
  /** Default: 'D' (PostgreSQL's unlabeled weight). */
  weight?: SearchWeight;
}

export interface SearchVectorDefinition {
  config: SearchConfig;
  /** Order is significant: it defines token positions for phrase matching. */
  columns: Array<string | SearchVectorColumn>;
}

export interface EntityDefinition {
  // ...existing fields...
  searchVectors?: Record<string, SearchVectorDefinition>;
}
```

Keying `searchVectors` as a `Record<string, SearchVectorDefinition>` matches `fields` and prevents duplicate vector names by construction.

#### Validation in `defineEntity()` (Zod, via `throwDefineValidationError`, `field: 'searchVectors'`)
1. Vector name matches `^[a-z][A-Za-z0-9]{0,23}$`.
2. Vector name does not equal any entity field name or system column (`id`, `tenantId`, `createdAt`, `updatedAt`, `deletedAt`).
3. `config` is in `SearchConfig`.
4. `columns` has 1–8 entries with no repeated field.
5. Every referenced field exists and has type `'string'` or `'enum'` (rejects `json`, numbers, timestamps, relations, etc.).
6. **Every referenced field with `options.encrypted === true` is rejected.**
7. Generated index name `<table>_<vector>_fts_<hash8>` is ≤ 63 bytes and does not collide with any Stage 1 index name.

#### Canonical Expression (`src/data/search-vector.ts`)

Every column is wrapped in `coalesce("col", '')` (even non-nullable columns, for consistency and resilience to schema edits). `setweight` is emitted only for weights `'A'`, `'B'`, `'C'`:

```sql
(setweight(to_tsvector('english'::regconfig, coalesce("title", '')), 'A') || to_tsvector('english'::regconfig, coalesce("body", '')))
```

### 4.4 Repository Query API (`src/types/context.ts` & `src/data/repository.ts`)

```ts
export interface TextSearchOptions {
  /** Key of entity.searchVectors. */
  vector: string;
  query: string;
  /** Default: 'websearch'. */
  mode?: 'websearch' | 'plain' | 'phrase';
}

export interface QueryOptions {
  // ...existing options...
  textSearch?: TextSearchOptions;
}
```

`count()` and `AggregateOptions` both extend `Pick<QueryOptions, 'dateFilters' | 'search' | 'in' | 'notEq' | 'textSearch'>`.

#### Semantics
- **Modes:** `'websearch'` → `websearch_to_tsquery`, `'plain'` → `plainto_tsquery`, `'phrase'` → `phraseto_tsquery`. None can throw syntax errors on arbitrary user input.
- **Empty / whitespace-only `query`:** filter and relevance ordering are skipped (consistent with `search.term`).
- **Validation:** unknown `vector`, unknown `mode`, or `query.length > 1024` throws `DataValidationError` (an ignored filter would silently widen results).
- **Zero searchable tokens** (e.g., punctuation-only or stop-words-only in PostgreSQL): matches zero rows (documented distinction from empty string).
- **Relevance ordering:** when `textSearch` is active and `orderBy` is omitted, default order is `ts_rank((<expr>), <tsquery>) DESC` followed by `"id" ASC` when the table has an `id` column (`if ((table as any).id)`). When `orderBy` is supplied, `ts_rank` is not computed.
- **No `rank` collision:** `orderBy: 'rank'` always refers to an entity column named `rank`, and relevance ranking without `textSearch` is unrepresentable.
- **Guards:** predicate is appended in `buildConditions()` alongside `tenantFilter()` and `softDeleteFilter()`. `buildConditions()` also calls `assertQueryableField()` on every column in the vector (defense-in-depth for entities constructed outside `defineEntity`). `aggregate()` forwards `textSearch` in both the PostgreSQL and in-memory repositories.

#### Example Generated SQL

```sql
SELECT "id", "title", "body", "tenant_id", "created_at", "updated_at"
FROM "article"
WHERE "tenant_id" = $1
  AND "deleted_at" IS NULL
  AND (setweight(to_tsvector('english'::regconfig, coalesce("title", '')), 'A') || to_tsvector('english'::regconfig, coalesce("body", '')))
      @@ websearch_to_tsquery('english'::regconfig, $2)
ORDER BY ts_rank(
  (setweight(to_tsvector('english'::regconfig, coalesce("title", '')), 'A') || to_tsvector('english'::regconfig, coalesce("body", ''))),
  websearch_to_tsquery('english'::regconfig, $2)
) DESC, "id" ASC
LIMIT 20;
```

### 4.5 In-Memory Test Repository (`src/testing/context.ts`)

`createInMemoryRepository` accepts an optional second parameter `{ searchVectors? }`, populated by `createTestData` from `entityDefs`. Calling `textSearch` with an unknown vector throws `DataValidationError` just like production.

#### Deterministic Algorithm
1. **Tokenize:** lowercase, split on `/[^\p{L}\p{N}]+/u`, drop empties.
2. **Document stream:** concatenate tokens from each vector column in declared order, tagging each token with its column's weight (`A`–`D`). Phrases can span column boundaries, matching PostgreSQL's `tsvector || tsvector` position shifting.
3. **Query parsing:**
   - `plain`: every token must appear.
   - `phrase`: all tokens must appear consecutively in order.
   - `websearch`: split on standalone case-insensitive `or` into OR-groups; within each group every item must match. Items are single words, `"quoted phrases"` (unterminated quote runs to end), or `-`-prefixed negations of either. A group of only negations matches rows lacking those terms.
4. **Zero tokens after parsing:** return `[]`.
5. **Score & tie-break:** for each distinct positive query token, take the highest weight among its occurrences (`A = 1.0`, `B = 0.4`, `C = 0.2`, `D = 0.1`) and sum. Sort by score descending, then `String(id)` ascending (when `id` exists).

#### Fidelity Boundaries (documented in `docs/testing/`)
- **Faithful:** boolean `AND`/`OR`, `-` negation, phrase adjacency, case-insensitivity, higher-weight match outranking lower-weight match.
- **Approximate:** relative ranking when match counts or document lengths differ.
- **Intentionally divergent (test against PostgreSQL):** stemming (`running` vs `run`), stop words, accents/diacritics, URL/email/hyphen tokenization, and PostgreSQL's 1 MB `tsvector` size limit.

### 4.6 Migrations, Rewriter & Operational Caveats

- **Initial create:**
  ```sql
  CREATE INDEX IF NOT EXISTS "article_content_fts_1a2b3c4d"
  ON "article" USING gin ((setweight(to_tsvector('english'::regconfig, coalesce("title", '')), 'A') || to_tsvector('english'::regconfig, coalesce("body", ''))));
  ```
- **Modifying columns, weights, or config:**
  ```sql
  DROP INDEX IF EXISTS "article_content_fts_1a2b3c4d";
  CREATE INDEX IF NOT EXISTS "article_content_fts_9f8e7d6c"
  ON "article" USING gin ((...new expression...));
  ```
- **`framework-migration-rewriter.ts`:** add `DROP INDEX` → `DROP INDEX IF EXISTS` rewriting (with `droppedIndexes` in `RewriteSummary`). Because the index name embeds `<hash8>`, `CREATE INDEX IF NOT EXISTS` is guaranteed not to silently keep a stale expression.
- **`migrate.ts` & `drift-inspector.ts`:** no changes required.

#### Documented PostgreSQL Caveats
1. **1 MB `tsvector` limit:** PostgreSQL caps a single `tsvector` at 1,048,575 bytes (and 16,383 lexeme positions). Inserting/updating an entity with multi-megabyte unchunked extracted text into an indexed vector will fail the write; huge documents should be chunked (or routed through RAG).
2. **Blocking index builds:** `CREATE INDEX` without `CONCURRENTLY` takes a `SHARE` lock (blocks writes) during initial creation on large tables.
3. **Soft-deleted rows:** the expression index includes soft-deleted rows unless filtered by a future partial predicate.

### 4.7 Stage 2 Test Checklist

- `defineEntity.test.ts`: valid frozen vector; rejects bad names, field/system name collisions, unknown config, empty/>8 columns, duplicate columns, non-string/enum fields, `encrypted: true` fields, >63-byte index name, Stage 1 name collision.
- `search-vector.test.ts` + `schema-generator.test.ts`: canonical expression (weighted, unweighted, nullable); hash determinism & sensitivity to config/weight/column/order changes; `getTableColumns(table)` has no extra column; Drizzle `generateDrizzleJson`/`generateMigration` lifecycle (create, no-op, modify, remove).
- `framework-migration-rewriter.test.ts`: `DROP INDEX` → `DROP INDEX IF EXISTS`; FTS `CREATE INDEX` with nested parens/quotes wrapped cleanly.
- `repository.test.ts`: `websearch`/`plain`/`phrase` SQL rendering (inlined config + bound query); automatic `ts_rank` + guarded `id` tie-break; explicit `orderBy` suppresses `ts_rank`; empty query no-op; validation errors (unknown vector/mode, >1024 chars); tenant/soft-delete/encrypted guards; `count` & `aggregate` forwarding; entity with field named `rank`; zero leakage on `create`/`createMany`/`update`/`updateWhere` + audit logs.
- Postgres integration suite: `EXPLAIN` verifies bitmap index scan; `english` stemming & stop words; cross-column phrase match; `A` outranks `D`; tenant isolation; `migrate push` idempotency and index swap on definition change.
- `testing/__tests__/context.test.ts`: boolean/phrase/negation/unterminated-quote/negation-only; `plain`/`phrase` modes; weight ordering + tie-break; empty vs zero-token query; unknown vector throws; `count`/`aggregate`/`findManyFields`; pinned non-stemming test (`running` ≠ `run`).
- `generate.test.ts`: `Record`/`CreateInput`/`UpdateInput` byte-identical with and without `searchVectors`.
- Docs: `docs/core-concepts/entities.md`, `docs/sdk-reference/`, `docs/testing/`, `docs/cli/`, and `packages/plumbus-core/instructions/entities.md`.
