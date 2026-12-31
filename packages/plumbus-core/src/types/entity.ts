import type { FieldDescriptor } from './fields.js';

// ── Entity Retention ──
export interface EntityRetention {
  duration: string;
}

// ── Entity Index Method & Operator Class ──
export const IndexMethod = {
  btree: 'btree',
  gin: 'gin',
  gist: 'gist',
  hash: 'hash',
} as const;
export type IndexMethod = (typeof IndexMethod)[keyof typeof IndexMethod];

/** Operator classes `opclass` and `{ column, opclass }` accept. `columnOptions` takes any name. */
export const IndexOpClass = {
  gin_trgm_ops: 'gin_trgm_ops',
  gist_trgm_ops: 'gist_trgm_ops',
  jsonb_ops: 'jsonb_ops',
  jsonb_path_ops: 'jsonb_path_ops',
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
 * - `null` emits `"col" IS NULL`
 * - `{ isNotNull: true }` emits `"col" IS NOT NULL`
 * - primitive emits `"col" = <literal>`
 */
export type IndexWhereValue = string | number | boolean | null | { isNotNull: true };
export type IndexWherePredicate = Record<string, IndexWhereValue>;

// ── Entity Index Definition ──
/** Options of one index key (`EntityIndexDefinition.columnOptions`). */
export interface EntityIndexColumn {
  order?: 'asc' | 'desc';
  /** Default: PostgreSQL's (`asc` → last, `desc` → first), so `ORDER BY col DESC` uses the index. */
  nulls?: 'first' | 'last';
  /**
   * Operator class, e.g. `gin_trgm_ops` (trigram search; the `pg_trgm` extension must exist,
   * see `plumbus migrate new`) or `jsonb_path_ops`.
   */
  opclass?: string;
}

export interface EntityIndexDefinition {
  /**
   * The index keys, in order: entity fields or framework columns (`id`, `createdAt`,
   * `updatedAt`, `tenantId`). May be empty when `expressions` gives the keys.
   * `{ column, opclass }` belongs to the core 0.8 form (see `method`).
   */
  columns: Array<string | IndexColumnSpec>;
  /** Per-key options, by column name: sort order, nulls placement, operator class. */
  columnOptions?: Record<string, EntityIndexColumn>;
  /**
   * SQL expressions indexed after `columns`, written with database column names, e.g.
   * `lower(display_name)` or `(metadata->>'kind')`. An index with expressions needs a `name`.
   */
  expressions?: string[];
  unique?: boolean;
  /**
   * Index method. Default `btree`. `gin` on one `field.json()` column without an `opclass`
   * uses `jsonb_path_ops` (serves the repository's `contains` filter). `gist`, `hash` and
   * `brin` are passed through.
   */
  using?: 'btree' | 'gin' | 'gist' | 'hash' | 'brin';
  /**
   * Partial index: an SQL predicate in database column names, e.g. `deleted_at IS NULL`, or
   * (core 0.8 form) an object by field name, e.g. `{ deletedAt: null }`.
   */
  where?: string | IndexWherePredicate;
  /**
   * Index name (default `<table>_<columns>_idx`). Required with `expressions`. In the core 0.8
   * form an index with a method, `opclass` or `where` also gets `_<hash8>` at the end.
   */
  name?: string;
  /**
   * Index method in the core 0.8 form: `method`, `opclass`, `{ column, opclass }` columns and an
   * object `where`. An index written this way keeps the name and SQL core 0.8 gives it. The form
   * cannot be combined with `using`, `columnOptions`, `expressions` or an SQL `where`.
   */
  method?: IndexMethod;
  /** Core 0.8 form: operator class of every column that does not name its own. */
  opclass?: IndexOpClass;
}

// ── Full-Text Search Vectors ──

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

export const SearchWeight = {
  A: 'A',
  B: 'B',
  C: 'C',
  D: 'D',
} as const;
export type SearchWeight = (typeof SearchWeight)[keyof typeof SearchWeight];

export interface SearchVectorColumn {
  field: string;
  /** Weight class for relevance ranking. Default: `'D'` (PostgreSQL unlabeled). */
  weight?: SearchWeight;
}

export interface SearchVectorDefinition {
  config: SearchConfig;
  /** Order is significant: it defines token positions for phrase matching. */
  columns: Array<string | SearchVectorColumn>;
  /**
   * Optional base name override for the generated GIN expression index
   * (`<indexName>_fts_<hash8>`, total <= 63 bytes, leaving 49 bytes for `indexName`).
   * Useful when long entity names exceed PostgreSQL's 63-byte identifier limit.
   */
  indexName?: string;
}

// ── Entity Definition ──
export interface EntityDefinition {
  name: string;
  description?: string;
  domain?: string;
  tags?: string[];
  owner?: string;

  fields: Record<string, FieldDescriptor>;
  /** Column lists, or objects with the options of `EntityIndexDefinition`. */
  indexes?: Array<string[] | EntityIndexDefinition>;
  /** Declarative PostgreSQL full-text search vectors backed by GIN expression indexes. */
  searchVectors?: Record<string, SearchVectorDefinition>;
  retention?: EntityRetention;
  tenantScoped?: boolean;
  /**
   * `'none'`: the repository writes no audit row for this entity's creates, updates and deletes (single or set-based).
   * For bookkeeping an application keeps for its own machinery (a delivery's state, a lease), whose every write would
   * otherwise be one ledger row nobody acts on. A cross-tenant refusal (`<Entity>.tenant_denied`) is still recorded.
   * Default: every mutation is audited.
   */
  audit?: 'none';
}
