import * as crypto from 'node:crypto';
import { DataValidationError } from '../errors/data-errors.js';
import { TextSearchMode, type TextSearchOptions } from '../types/context.js';
import {
  type EntityDefinition,
  type EntityIndexDefinition,
  IndexMethod,
  type IndexOpClass,
  type IndexWherePredicate,
  type IndexWhereValue,
  SearchConfig,
  type SearchVectorDefinition,
  SearchWeight,
} from '../types/entity.js';
import type { FieldDescriptor } from '../types/fields.js';

/** PostgreSQL NAMEDATALEN - 1 (63 bytes max per identifier). */
export const PG_IDENTIFIER_MAX_BYTES = 63;

/** Maximum allowed length for a `textSearch.query` string. */
export const TEXT_SEARCH_MAX_QUERY_LENGTH = 1024;

/** Maximum number of columns allowed in a single search vector. */
export const SEARCH_VECTOR_MAX_COLUMNS = 8;

/** Convert camelCase to snake_case for PostgreSQL table/column/index naming. */
export function camelToSnake(str: string): string {
  return str
    .replace(/([A-Z])/g, '_$1')
    .toLowerCase()
    .replace(/^_/, '');
}

/** Return UTF-8 byte length of a PostgreSQL identifier. */
export function pgIdentifierByteLength(name: string): number {
  return Buffer.byteLength(name, 'utf8');
}

// ── Stage 1: Index Normalization, Opclass Rules & Partial-Index SQL ──

export interface OpClassRule {
  methods: readonly IndexMethod[];
  fieldTypes: readonly FieldDescriptor['type'][];
  extension: string | null;
  forbidEncrypted: boolean;
}

export const OPCLASS_RULES: Record<IndexOpClass, OpClassRule> = {
  gin_trgm_ops: {
    methods: [IndexMethod.gin],
    fieldTypes: ['string', 'enum'],
    extension: 'pg_trgm',
    forbidEncrypted: true,
  },
  gist_trgm_ops: {
    methods: [IndexMethod.gist],
    fieldTypes: ['string', 'enum'],
    extension: 'pg_trgm',
    forbidEncrypted: true,
  },
  jsonb_ops: {
    methods: [IndexMethod.gin],
    fieldTypes: ['json'],
    extension: null,
    forbidEncrypted: false,
  },
  jsonb_path_ops: {
    methods: [IndexMethod.gin],
    fieldTypes: ['json'],
    extension: null,
    forbidEncrypted: false,
  },
  text_pattern_ops: {
    methods: [IndexMethod.btree],
    fieldTypes: ['string', 'enum'],
    extension: null,
    forbidEncrypted: true,
  },
  varchar_pattern_ops: {
    methods: [IndexMethod.btree],
    fieldTypes: ['string', 'enum'],
    extension: null,
    forbidEncrypted: true,
  },
};

export interface NormalizedIndexColumn {
  column: string;
  opclass?: IndexOpClass;
}

export interface NormalizedEntityIndex {
  columns: NormalizedIndexColumn[];
  unique: boolean;
  method: IndexMethod;
  where?: IndexWherePredicate;
  name?: string;
}

export function normalizeEntityIndex(
  entry: string[] | EntityIndexDefinition,
): NormalizedEntityIndex {
  if (Array.isArray(entry)) {
    return {
      columns: entry.map((column) => ({ column })),
      unique: false,
      method: IndexMethod.btree,
    };
  }

  const defaultOpclass = entry.opclass;
  const columns: NormalizedIndexColumn[] = entry.columns.map((col) => {
    if (typeof col === 'string') {
      return defaultOpclass ? { column: col, opclass: defaultOpclass } : { column: col };
    }
    const opclass = col.opclass ?? defaultOpclass;
    return opclass ? { column: col.column, opclass } : { column: col.column };
  });

  return {
    columns,
    unique: entry.unique === true,
    method: entry.method ?? IndexMethod.btree,
    ...(entry.where ? { where: entry.where } : {}),
    ...(entry.name ? { name: entry.name } : {}),
  };
}

function isNotNullMarker(value: IndexWhereValue): value is { isNotNull: true } {
  return (
    typeof value === 'object' &&
    value !== null &&
    'isNotNull' in value &&
    (value as { isNotNull?: unknown }).isNotNull === true
  );
}

function formatSqlLiteral(value: string | number | boolean): string {
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error(`Index where predicate numeric value must be finite, got ${value}`);
    }
    return String(value);
  }
  return `'${value.replace(/'/g, "''")}'`;
}

const SAFE_SQL_IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function assertSafeSqlColumn(fieldName: string): string {
  const col = camelToSnake(fieldName);
  if (!SAFE_SQL_IDENTIFIER_RE.test(col)) {
    throw new Error(`Invalid SQL column identifier "${fieldName}" (mapped to "${col}")`);
  }
  return `"${col}"`;
}

/**
 * Compile a structured `IndexWherePredicate` into deterministic PostgreSQL SQL
 * suitable for `CREATE INDEX ... WHERE <sql>`.
 */
export function buildIndexWhereSql(where: IndexWherePredicate): string {
  const keys = Object.keys(where).sort();
  const clauses: string[] = [];
  for (const key of keys) {
    const val = where[key];
    if (val === undefined) continue;
    const colSql = assertSafeSqlColumn(key);
    if (val === null) {
      clauses.push(`${colSql} IS NULL`);
    } else if (isNotNullMarker(val)) {
      clauses.push(`${colSql} IS NOT NULL`);
    } else {
      clauses.push(`${colSql} = ${formatSqlLiteral(val)}`);
    }
  }
  return clauses.join(' AND ');
}

function shortHash(input: string): string {
  return crypto.createHash('sha256').update(input).digest('hex').slice(0, 8);
}

/**
 * Compute the PostgreSQL index name for an `EntityIndexDefinition`.
 *
 * Legacy plain B-tree indexes without `opclass` or `where` retain the exact
 * `${tableName}_${cols}_idx` naming for 100% snapshot compatibility.
 * Indexes with a non-btree method, opclass, or partial `where` predicate
 * automatically disambiguate with method and/or a deterministic 8-char hash
 * so multiple indexes on the same columns never collide and `migrate push`
 * detects predicate/opclass edits.
 */
export function resolveEntityIndexName(
  tableName: string,
  entry: string[] | EntityIndexDefinition,
): string {
  const norm = normalizeEntityIndex(entry);
  const colPart = norm.columns.map((c) => camelToSnake(c.column)).join('_');
  const hasOpclass = norm.columns.some((c) => c.opclass !== undefined);
  const hasWhere = norm.where !== undefined && Object.keys(norm.where).length > 0;

  // Plain B-tree without opclass or partial predicate: `drizzle-kit` pushSchema
  // already diffs columns and uniqueness, so legacy/explicit names stay verbatim.
  if (norm.method === IndexMethod.btree && !hasOpclass && !hasWhere) {
    return norm.name ?? `${tableName}_${colPart}_idx`;
  }

  // Embed a deterministic 8-char hash of the canonical method/opclass/where spec
  // (including when an explicit `name` is provided) because drizzle-kit's
  // `pushSchema` ignores `where` and `opclass` edits on same-named indexes.
  const canonicalKey = JSON.stringify({
    method: norm.method,
    unique: norm.unique,
    columns: norm.columns.map((c) => [camelToSnake(c.column), c.opclass ?? null]),
    where: hasWhere && norm.where ? buildIndexWhereSql(norm.where) : null,
  });
  const hash8 = shortHash(canonicalKey);

  if (norm.name) {
    return `${norm.name}_${hash8}`;
  }

  if (norm.method !== IndexMethod.btree) {
    return `${tableName}_${colPart}_${norm.method}_${hash8}_idx`;
  }
  return `${tableName}_${colPart}_${hash8}_idx`;
}

/**
 * Collect sorted unique PostgreSQL extension names required by a set of
 * entities (e.g. `['pg_trgm']` when any entity declares `gin_trgm_ops` or
 * `gist_trgm_ops`).
 */
export function collectRequiredExtensions(entities: EntityDefinition[]): string[] {
  const extensions = new Set<string>();
  for (const entity of entities) {
    if (!entity.indexes) continue;
    for (const entry of entity.indexes) {
      const norm = normalizeEntityIndex(entry);
      for (const col of norm.columns) {
        if (!col.opclass) continue;
        const rule = OPCLASS_RULES[col.opclass];
        if (rule?.extension) {
          extensions.add(rule.extension);
        }
      }
    }
  }
  return [...extensions].sort();
}

/**
 * Determine which PostgreSQL extensions should be prepended as
 * `CREATE EXTENSION IF NOT EXISTS "<ext>";` to a generated migration based on
 * the opclasses referenced in the migration's SQL statements.
 */
export function collectExtensionsForStatements(
  entities: EntityDefinition[],
  statements: string[],
): string[] {
  const required = collectRequiredExtensions(entities);
  if (required.length === 0 || statements.length === 0) return [];

  const joined = statements.join('\n');
  const needed = new Set<string>();
  for (const [opclass, rule] of Object.entries(OPCLASS_RULES)) {
    if (!rule.extension || !required.includes(rule.extension)) continue;
    if (new RegExp(`\\b${opclass}\\b`, 'i').test(joined)) {
      needed.add(rule.extension);
    }
  }
  return [...needed].sort();
}

// ── Stage 2: Full-Text Search Vectors ──

const VALID_SEARCH_CONFIGS = new Set<string>(Object.values(SearchConfig));
const VALID_SEARCH_WEIGHTS = new Set<string>(Object.values(SearchWeight));

export interface NormalizedSearchVectorColumn {
  field: string;
  weight: SearchWeight;
}

export function normalizeSearchVectorColumns(
  def: SearchVectorDefinition,
): NormalizedSearchVectorColumn[] {
  return def.columns.map((col) => {
    if (typeof col === 'string') {
      return { field: col, weight: SearchWeight.D };
    }
    return { field: col.field, weight: col.weight ?? SearchWeight.D };
  });
}

/**
 * Build the canonical PostgreSQL `tsvector` expression for a `SearchVectorDefinition`.
 *
 * Shared between `schema-generator.ts` (for `CREATE INDEX ... USING gin (...)`)
 * and `repository.ts` (for `@@` filtering and `ts_rank` ordering) so PostgreSQL's
 * planner always matches the expression index.
 *
 * The `config` value is validated against the closed `SearchConfig` allowlist and
 * inlined as `'config'::regconfig` so generic plans match the index.
 */
export function buildSearchVectorExpression(def: SearchVectorDefinition): string {
  if (!VALID_SEARCH_CONFIGS.has(def.config)) {
    throw new Error(`Invalid search vector config "${String(def.config)}"`);
  }
  const cols = normalizeSearchVectorColumns(def);
  if (cols.length === 0) {
    throw new Error('Search vector must include at least one column');
  }

  const parts = cols.map(({ field, weight }) => {
    if (!VALID_SEARCH_WEIGHTS.has(weight)) {
      throw new Error(`Invalid search vector weight "${String(weight)}"`);
    }
    const colSql = assertSafeSqlColumn(field);
    const base = `to_tsvector('${def.config}'::regconfig, coalesce(${colSql}, ''))`;
    return weight === SearchWeight.D ? base : `setweight(${base}, '${weight}')`;
  });

  return `(${parts.join(' || ')})`;
}

/**
 * Compute the deterministic GIN expression index name for a search vector:
 * `<table>_<vector>_fts_<hash8>` where `hash8` is the first 8 hex characters
 * of sha256 of the canonical expression.
 *
 * Embedding the expression hash ensures both `migrate generate` and `migrate push`
 * detect changes to columns, column order, weights, or regconfig.
 */
export function buildSearchVectorIndexName(
  tableName: string,
  vectorName: string,
  def: SearchVectorDefinition,
): string {
  const expr = buildSearchVectorExpression(def);
  const hash8 = shortHash(expr);
  const base = def.indexName ?? `${tableName}_${camelToSnake(vectorName)}`;
  return `${base}_fts_${hash8}`;
}

export function getTsQueryFunction(
  mode: TextSearchMode,
): 'websearch_to_tsquery' | 'plainto_tsquery' | 'phraseto_tsquery' {
  switch (mode) {
    case 'websearch':
      return 'websearch_to_tsquery';
    case 'plain':
      return 'plainto_tsquery';
    case 'phrase':
      return 'phraseto_tsquery';
  }
}

// ── Stage 2: Deterministic In-Memory Full-Text Search Evaluator ──

const WEIGHT_SCORE: Record<SearchWeight, number> = {
  A: 1.0,
  B: 0.4,
  C: 0.2,
  D: 0.1,
};

const TOKEN_SPLIT_RE = /[^\p{L}\p{N}]+/u;

interface NormalizedWeightedColumn {
  field: string;
  weightScore: number;
}

interface CachedDocumentTokens {
  rawValues: unknown[];
  tokens: string[];
  bestWeightByToken: Map<string, number>;
}

interface RowTokenCache {
  defKey: string;
  entry: CachedDocumentTokens;
  extra?: Map<string, CachedDocumentTokens>;
}

const documentTokenCache = new WeakMap<object, RowTokenCache>();

/** Tokenize text with `simple`-style normalization: lowercase, split on non-letter/non-digit runs. */
export function tokenizeText(text: string): string[] {
  return text.toLowerCase().split(TOKEN_SPLIT_RE).filter(Boolean);
}

function normalizeWeightedColumns(def: SearchVectorDefinition): {
  cols: NormalizedWeightedColumn[];
  defKey: string;
} {
  const cols: NormalizedWeightedColumn[] = [];
  let defKey = '';
  for (let i = 0; i < def.columns.length; i++) {
    const col = def.columns[i];
    if (!col) continue;
    const field = typeof col === 'string' ? col : col.field;
    const weight = typeof col === 'string' ? SearchWeight.D : (col.weight ?? SearchWeight.D);
    const weightScore = WEIGHT_SCORE[weight];
    cols.push({ field, weightScore });
    defKey += i === 0 ? `${field}:${weightScore}` : `|${field}:${weightScore}`;
  }
  return { cols, defKey };
}

function buildCachedDocumentTokensFromValues(
  rawValues: unknown[],
  cols: NormalizedWeightedColumn[],
): CachedDocumentTokens {
  const tokens: string[] = [];
  const bestWeightByToken = new Map<string, number>();

  for (let i = 0; i < cols.length; i++) {
    const col = cols[i];
    if (!col) continue;
    const raw = rawValues[i];
    if (raw == null) continue;
    const parts = String(raw).toLowerCase().split(TOKEN_SPLIT_RE);
    const weightScore = col.weightScore;
    for (let j = 0; j < parts.length; j++) {
      const tok = parts[j];
      if (!tok) continue;
      tokens.push(tok);
      const prev = bestWeightByToken.get(tok);
      if (prev === undefined || weightScore > prev) {
        bestWeightByToken.set(tok, weightScore);
      }
    }
  }

  return { rawValues, tokens, bestWeightByToken };
}

function buildCachedDocumentTokens(
  record: Record<string, unknown>,
  cols: NormalizedWeightedColumn[],
): CachedDocumentTokens {
  const len = cols.length;
  const rawValues: unknown[] = new Array(len);
  for (let i = 0; i < len; i++) {
    const col = cols[i];
    rawValues[i] = col ? record[col.field] : undefined;
  }
  return buildCachedDocumentTokensFromValues(rawValues, cols);
}

/**
 * Validate a cached document entry against `record` in a single read pass.
 * On a cache hit, returns the existing entry with zero allocations; on any
 * field change (or non-primitive field value), captures the already-read values
 * and reads each remaining column at most once so accessor-backed fields are
 * never evaluated twice per search call.
 */
function validateOrRebuildDocumentTokens(
  entry: CachedDocumentTokens,
  record: Record<string, unknown>,
  cols: NormalizedWeightedColumn[],
): CachedDocumentTokens {
  const len = cols.length;
  if (entry.rawValues.length !== len) {
    return buildCachedDocumentTokens(record, cols);
  }
  for (let i = 0; i < len; i++) {
    const col = cols[i];
    if (!col) return buildCachedDocumentTokens(record, cols);
    const raw = record[col.field];
    if (!Object.is(raw, entry.rawValues[i]) || (raw !== null && typeof raw === 'object')) {
      const rawValues: unknown[] = new Array(len);
      for (let k = 0; k < i; k++) {
        rawValues[k] = entry.rawValues[k];
      }
      rawValues[i] = raw;
      for (let k = i + 1; k < len; k++) {
        const nextCol = cols[k];
        rawValues[k] = nextCol ? record[nextCol.field] : undefined;
      }
      return buildCachedDocumentTokensFromValues(rawValues, cols);
    }
  }
  return entry;
}

function getDocumentTokens(
  row: unknown,
  cols: NormalizedWeightedColumn[],
  defKey: string,
): CachedDocumentTokens {
  if (row === null || typeof row !== 'object') {
    return buildCachedDocumentTokens((row ?? {}) as Record<string, unknown>, cols);
  }
  const record = row as Record<string, unknown>;
  const cached = documentTokenCache.get(record);
  if (cached !== undefined) {
    if (cached.defKey === defKey) {
      const resolved = validateOrRebuildDocumentTokens(cached.entry, record, cols);
      if (resolved !== cached.entry) {
        cached.entry = resolved;
      }
      return resolved;
    }
    const extraEntry = cached.extra?.get(defKey);
    if (extraEntry !== undefined) {
      const resolved = validateOrRebuildDocumentTokens(extraEntry, record, cols);
      if (resolved !== extraEntry) {
        cached.extra?.set(defKey, resolved);
      }
      return resolved;
    }
    const rebuilt = buildCachedDocumentTokens(record, cols);
    if (!cached.extra) {
      cached.extra = new Map();
    } else if (cached.extra.size >= 16) {
      const oldestKey = cached.extra.keys().next().value;
      if (oldestKey !== undefined) cached.extra.delete(oldestKey);
    }
    cached.extra.set(defKey, rebuilt);
    return rebuilt;
  }

  const entry = buildCachedDocumentTokens(record, cols);
  documentTokenCache.set(record, { defKey, entry });
  return entry;
}

interface QueryItem {
  tokens: string[];
  phrase: boolean;
  negated: boolean;
}

type QueryGroup = QueryItem[];

function parseWebsearchQuery(query: string): QueryGroup[] {
  const groups: QueryGroup[] = [[]];
  let i = 0;
  const len = query.length;

  const pushItem = (item: QueryItem) => {
    const current = groups[groups.length - 1];
    if (current) current.push(item);
  };

  while (i < len) {
    // Skip whitespace
    while (i < len && /\s/.test(query[i] ?? '')) i++;
    if (i >= len) break;

    let negated = false;
    if (query[i] === '-') {
      // `-` negates the immediately following word or quoted phrase (when not followed by whitespace)
      const next = query[i + 1];
      if (next !== undefined && !/\s/.test(next)) {
        negated = true;
        i++;
      } else {
        i++;
        continue;
      }
    }

    if (query[i] === '"') {
      // Quoted phrase; unterminated quote runs to end of input
      i++; // consume opening quote
      const start = i;
      while (i < len && query[i] !== '"') i++;
      const inner = query.slice(start, i);
      if (i < len && query[i] === '"') i++; // consume closing quote
      const tokens = tokenizeText(inner);
      if (tokens.length > 0) {
        pushItem({ tokens, phrase: tokens.length > 1, negated });
      }
      continue;
    }

    // Unquoted run up to whitespace or quote
    const start = i;
    while (i < len && !/\s/.test(query[i] ?? '') && query[i] !== '"') i++;
    const rawWord = query.slice(start, i);

    // Standalone `OR` (case-insensitive, unnegated) starts a new OR-group
    if (!negated && rawWord.toLowerCase() === 'or') {
      const current = groups[groups.length - 1];
      if (current && current.length > 0) {
        groups.push([]);
      }
      continue;
    }

    const tokens = tokenizeText(rawWord);
    if (tokens.length > 0) {
      for (const tok of tokens) {
        pushItem({ tokens: [tok], phrase: false, negated });
      }
    }
  }

  return groups.filter((g) => g.length > 0);
}

function parseQuery(query: string, mode: TextSearchMode): QueryGroup[] {
  if (mode === 'plain') {
    const tokens = tokenizeText(query);
    if (tokens.length === 0) return [];
    return [tokens.map((t) => ({ tokens: [t], phrase: false, negated: false }))];
  }
  if (mode === 'phrase') {
    const tokens = tokenizeText(query);
    if (tokens.length === 0) return [];
    return [[{ tokens, phrase: true, negated: false }]];
  }
  return parseWebsearchQuery(query);
}

function containsPhrase(docTokens: string[], needle: string[]): boolean {
  const needleLen = needle.length;
  const docLen = docTokens.length;
  if (needleLen === 0 || needleLen > docLen) return false;
  const first = needle[0];
  const limit = docLen - needleLen;
  outer: for (let i = 0; i <= limit; i++) {
    if (docTokens[i] !== first) continue;
    for (let j = 1; j < needleLen; j++) {
      if (docTokens[i + j] !== needle[j]) continue outer;
    }
    return true;
  }
  return false;
}

function itemMatches(
  docTokens: string[],
  bestWeightByToken: Map<string, number>,
  item: QueryItem,
): boolean {
  let present: boolean;
  const itemTokens = item.tokens;
  if (item.phrase) {
    // Fast-reject phrase unless all constituent tokens exist in the document
    present = true;
    for (let i = 0; i < itemTokens.length; i++) {
      const tok = itemTokens[i];
      if (tok === undefined || !bestWeightByToken.has(tok)) {
        present = false;
        break;
      }
    }
    if (present && itemTokens.length > 1) {
      present = containsPhrase(docTokens, itemTokens);
    }
  } else {
    present = true;
    for (let i = 0; i < itemTokens.length; i++) {
      const tok = itemTokens[i];
      if (tok === undefined || !bestWeightByToken.has(tok)) {
        present = false;
        break;
      }
    }
  }
  return item.negated ? !present : present;
}

/**
 * Evaluate `textSearch` against an array of in-memory records using deterministic
 * `simple`-style tokenization, returning matched rows with relevance scores.
 */
export function evaluateInMemoryTextSearch<T>(
  rows: T[],
  def: SearchVectorDefinition,
  query: string,
  mode: TextSearchMode,
): Array<{ row: T; score: number }> {
  const groups = parseQuery(query, mode);
  if (groups.length === 0) {
    // Non-empty query with zero searchable tokens (e.g. punctuation-only) matches nothing,
    // matching PostgreSQL's `simple` tokenization (stemming and stop words are PG-only).
    return [];
  }

  const positiveTokens = new Set<string>();
  for (const group of groups) {
    for (const item of group) {
      if (!item.negated) {
        for (const t of item.tokens) positiveTokens.add(t);
      }
    }
  }
  // Sort distinct positive query tokens canonically so floating-point weight summation
  // is invariant under query word permutation (e.g. "x y z" === "z y x").
  const positiveTokenList = Array.from(positiveTokens).sort();
  const { cols, defKey } = normalizeWeightedColumns(def);

  const matches: Array<{ row: T; score: number }> = [];
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r] as T;
    const doc = getDocumentTokens(row, cols, defKey);
    const { tokens: docTokens, bestWeightByToken } = doc;

    let matched = false;
    for (let g = 0; g < groups.length; g++) {
      const group = groups[g];
      if (!group) continue;
      let groupMatched = true;
      for (let it = 0; it < group.length; it++) {
        const item = group[it];
        if (item && !itemMatches(docTokens, bestWeightByToken, item)) {
          groupMatched = false;
          break;
        }
      }
      if (groupMatched) {
        matched = true;
        break;
      }
    }
    if (!matched) continue;

    // Best weight per distinct positive query token, summed
    let score = 0;
    for (let p = 0; p < positiveTokenList.length; p++) {
      const tok = positiveTokenList[p];
      if (tok !== undefined) {
        const w = bestWeightByToken.get(tok);
        if (w !== undefined) score += w;
      }
    }
    matches.push({ row, score });
  }

  return matches;
}

const searchModes = new Set<string>(Object.values(TextSearchMode));

export function validateTextSearch(
  search: TextSearchOptions,
  entity: string,
  vectors: EntityDefinition['searchVectors'],
  operation?: string,
) {
  const details = {
    entity,
    field: 'textSearch',
    ...(operation === undefined ? {} : { operation }),
  };
  const { vector, query } = search;
  if (!vectors || !Object.hasOwn(vectors, vector)) {
    throw new DataValidationError(`Unknown search vector "${vector}" on entity "${entity}"`, {
      ...details,
      vector,
    });
  }
  const mode = search.mode ?? TextSearchMode.websearch;
  if (!searchModes.has(mode)) {
    throw new DataValidationError(`Invalid textSearch mode "${String(mode)}"`, {
      ...details,
      mode,
    });
  }
  if (typeof query !== 'string') {
    throw new DataValidationError('textSearch.query must be a string', details);
  }
  if (query.includes('\u0000')) {
    throw new DataValidationError('textSearch.query must not contain NUL bytes', details);
  }
  if (query.length > TEXT_SEARCH_MAX_QUERY_LENGTH) {
    throw new DataValidationError(
      `textSearch.query exceeds maximum length of ${TEXT_SEARCH_MAX_QUERY_LENGTH} characters`,
      { ...details, length: query.length, maxLength: TEXT_SEARCH_MAX_QUERY_LENGTH },
    );
  }
  return { def: vectors[vector] as SearchVectorDefinition, mode };
}
