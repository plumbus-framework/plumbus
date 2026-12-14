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

/** Closed allowlist of PostgreSQL operator classes validated at defineEntity() time. */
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
export interface EntityIndexDefinition {
  columns: Array<string | IndexColumnSpec>;
  unique?: boolean;
  /** Index access method. Default: `'btree'`. */
  method?: IndexMethod;
  /**
   * Shorthand operator class applied to any column in `columns` that does not
   * declare its own per-column `opclass`.
   */
  opclass?: IndexOpClass;
  /** Structured WHERE predicate for partial indexes (e.g. `{ deletedAt: null }`). */
  where?: IndexWherePredicate;
  /**
   * Optional explicit PostgreSQL index name (total resolved name <= 63 bytes).
   * Plain B-tree indexes without `opclass` or `where` use `name` verbatim;
   * non-btree, opclass, or partial indexes append `_<hash8>` (leaving 54 bytes
   * for `name`) so `plumbus migrate push` detects `where`/`opclass` edits.
   */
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
  /** Backward compatible: legacy `string[][]` still valid; object form supports `unique`, `method`, `opclass`, `where`, and `name`. */
  indexes?: Array<string[] | EntityIndexDefinition>;
  /** Declarative PostgreSQL full-text search vectors backed by GIN expression indexes. */
  searchVectors?: Record<string, SearchVectorDefinition>;
  retention?: EntityRetention;
  tenantScoped?: boolean;
}
