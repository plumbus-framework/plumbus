import type { FieldDescriptor } from './fields.js';

// ── Entity Retention ──
export interface EntityRetention {
  duration: string;
}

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
   */
  columns: string[];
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
  /** Partial index: an SQL predicate in database column names, e.g. `deleted_at IS NULL`. */
  where?: string;
  /** Index name (default `<table>_<columns>_idx`). Required with `expressions`. */
  name?: string;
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
  /** Backward compatible: legacy `string[][]` still valid; new entries may declare `unique`. */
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
