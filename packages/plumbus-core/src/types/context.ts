import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { JobDispatchService } from '../jobs/index.js';
import type { IdempotencyStore } from '../idempotency/index.js';
export type { JobDispatchService } from '../jobs/index.js';

import type { DecisionCall, DecisionQuestions, DecisionResult } from '@plumbus/ai-decision/types';
import type { z } from 'zod';
import type { AICostRecordInput } from '../ai/cost-tracker.js';
import type { AIImageInput } from '../ai/image-input.js';
import type { GovernedArtifactStore } from '../ai/governed-artifacts.js';
import type {
  AIPromptCacheOption,
  AITool,
  AIToolCall,
  AIToolChoice,
  AIToolExecutionOptions,
  ChatMessage,
  ProviderAssistantState,
} from '../ai/provider.js';
import type { ApprovalService, AuthorizationProvider } from '../approvals/types.js';
import type { AIReasoningConfig, ReasoningEffort } from './prompt.js';

// Re-export the provider tool-calling protocol types on the context surface.
export type {
  AICacheConfig,
  AIPromptCacheOption,
  AIPromptCacheTtl,
  AIProviderCapabilities,
  AITool,
  AIToolCall,
  AIToolChoice,
  AIToolExecutionOptions,
  ProviderAssistantState,
} from '../ai/provider.js';

import type { InvocationEmitScope } from '../execution/invocation-emit-scope.js';
import type { AuditService } from './audit.js';
import type { CapabilityContract } from './capability.js';
import type { FlowWakeSkipReason } from './enums.js';
import type { ErrorService } from './errors.js';
import type {
  RegisteredAppConfig,
  RegisteredCapabilityName,
  RegisteredEntities,
  RegisteredEventName,
  RegisteredEventPayloadMap,
  RegisteredFlowName,
} from './registry.js';
import type { AuthContext } from './security.js';
import type { TranslationService } from './translation.js';

// ── Full-Text Search Query Options ──
export const TextSearchMode = {
  websearch: 'websearch',
  plain: 'plain',
  phrase: 'phrase',
} as const;
export type TextSearchMode = (typeof TextSearchMode)[keyof typeof TextSearchMode];

export interface TextSearchOptions {
  /** Key of `entity.searchVectors`. */
  vector: string;
  /** Free-text search query. Empty or only spaces: a read is neither filtered nor ranked; `deleteMany` and `updateMany` refuse it, since it would match every row. */
  query: string;
  /** PostgreSQL query parser mode. Default: `'websearch'`. */
  mode?: TextSearchMode;
}

// ── Query Options (pagination, sorting, date ranges) ──
export interface QueryOptions {
  /**
   * Max rows to return: a whole number, `0` or more, returned exactly as asked (no silent
   * clamp). Omitted, the read returns every matching row up to the host's read ceiling
   * (`data.readCeiling`, default 1000). A limit above the ceiling, or an unlimited read that
   * matches more rows than the ceiling, is reported (`readCeilingMode: 'warn'`, the default)
   * or refused with `DataReadCeilingError` (`'error'`) unless `unbounded` is set.
   */
  limit?: number;
  /**
   * Opt this read out of the read ceiling: every matching row (or exactly `limit` rows) is
   * loaded into the process. Greppable on purpose — use it only where the whole set is really
   * needed and known to stay small, and prefer `findPage`, `count`, `exists` or `aggregate`.
   */
  unbounded?: boolean;
  /** Number of rows to skip (default 0) */
  offset?: number;
  /** Column name or multi-column sort spec — validated against entity table columns */
  orderBy?: string | Array<{ column: string; dir?: 'asc' | 'desc' }>;
  /** Default sort direction (default 'desc') — applied to a string `orderBy`, and the fallback for array specs that omit `dir` */
  orderDir?: 'asc' | 'desc';
  /** Date range filters: { columnName: { gte?: Date, lte?: Date } } */
  dateFilters?: Record<string, { gte?: Date; lte?: Date }>;
  /** OR-of-ILIKE across the given entity fields for a free-text term. */
  search?: { columns: string[]; term: string };
  /**
   * Full-text search against a declared `entity.searchVectors` entry. Without `orderBy`,
   * `findMany` and `findManyFields` return the best matches first; every other call only filters.
   */
  textSearch?: TextSearchOptions;
  /**
   * field → allowed values (SQL IN). An empty list allows no value, so the read matches no
   * rows (core 0.9.0-beta.12 and earlier ignored an empty list, so the read matched every row).
   * To make a filter optional, leave the key out when there is nothing to filter by.
   *
   * The list travels as one array parameter (`col = ANY($1::type[])`), not one bind parameter
   * per value, so a list of any length stays under PostgreSQL's 65,535-parameter limit and
   * every length shares one prepared statement.
   */
  in?: Record<string, Array<string | number>>;
  /**
   * field → values the row must hold none of (`col <> ALL($1::type[])`, one array parameter
   * like `in`). An empty list excludes nothing. As with `notEq` and SQL `NOT IN`, a row whose
   * column is NULL does not match (leave such columns out, or add the NULL rows another way).
   */
  notIn?: Record<string, Array<string | number>>;
  /** field → value the row must NOT equal (SQL <>). A row whose column is NULL does not match. */
  notEq?: Record<string, string | number>;
  /**
   * JSON containment on `field.json()` columns: field → a JSON value the column must contain
   * (`col @> $1::jsonb`). `{ assetIds: [id] }` matches rows whose `assetIds` array holds `id`;
   * `{ meta: { kind: 'draft' } }` matches rows whose object has that key and value. Several
   * fields must all match. A GIN index declared on the column
   * (`indexes: [{ columns: ['assetIds'], using: 'gin' }]`, `jsonb_path_ops`) serves it.
   * Only json fields may be named; any other field is refused.
   */
  contains?: Record<string, unknown>;
}

/** The WHERE filters of a call, without order, limit or paging keys. */
export type QueryFilters = Pick<
  QueryOptions,
  'dateFilters' | 'search' | 'textSearch' | 'in' | 'notIn' | 'notEq' | 'contains'
>;

// ── Set-based writes (deleteMany / updateMany) ──

/**
 * How a set-based write is recorded in the audit trail.
 *
 * - `'per-row'` (the default): one row per affected record, the same rows a loop of
 *   `delete(id)` / `update(id, …)` would write (`<Entity>.delete` with `{ id }`,
 *   `<Entity>.update` with `{ id, …masked values }`), inserted in batches. Nothing is less
 *   visible than the loop it replaces.
 * - `'summary'`: one `<Entity>.deleteMany` / `<Entity>.updateMany` row per statement with the
 *   masked filter, the limit and the row count (and, for an update, the masked values) — not
 *   the ids. Choose it explicitly where the per-record trail is not needed.
 *
 * Masked fields are masked in both. An entity whose repository has no audit service writes
 * neither, as for its single-record writes.
 */
export type SetWriteAudit = 'per-row' | 'summary';

/** Options of `deleteMany` / `updateMany`: the filters of `findMany`, a bound and the audit mode. */
export interface SetWriteOptions extends QueryFilters {
  /**
   * Most rows one call changes: a whole number of at least 1. Required, so no set-based write
   * is unbounded by accident. To process more, call again until `count` is below `limit` — for
   * `updateMany`, with a filter the updated rows no longer match, or the same rows are found again.
   */
  limit: number;
  /**
   * Which rows a call takes when more than `limit` match (default `id` ascending). Columns of
   * the entity, as for `findMany`.
   */
  orderBy?: string | Array<{ column: string; dir?: 'asc' | 'desc' }>;
  /** Direction for a string `orderBy` and array specs without `dir` (default 'asc'). */
  orderDir?: 'asc' | 'desc';
  /** Audit mode (default `'per-row'`); see {@link SetWriteAudit}. */
  audit?: SetWriteAudit;
}

/** Options of `createMany`. */
export interface CreateManyOptions {
  /**
   * `'summary'` (default): one `<Entity>.createMany` row per call (count and a masked sample).
   * `'per-row'`: one `<Entity>.create` row per record, the same as `create()` writes, inserted
   * together. Masked fields are masked in both.
   */
  audit?: SetWriteAudit;
}

/** What a set-based write changed. */
export interface SetWriteResult {
  /** Rows deleted or updated by this call (at most `limit`). */
  count: number;
  /** Their ids. */
  ids: string[];
}

/** Options of `Repository.update`. */
export interface UpdateOptions {
  /**
   * `false`: read nothing back (`RETURNING id` only, to detect a missing row); the call resolves
   * to `undefined`. Default: the whole updated row.
   */
  returning?: false;
}

/** What `update` resolves to for its options: the row, or nothing (`returning: false`). */
export type UpdateResult<T, O> = O extends { returning: false } ? unknown : T;

// ── Aggregate Options (SUM / AVG / MIN / MAX / COUNT / DISTINCT in SQL) ──

/** A value in an aggregate result row: a group-key value or a computed aggregate. */
export type AggregateValue = string | number | boolean | Date | null;

/**
 * One row returned by `Repository.aggregate`. Keys are:
 * - each `groupBy` column, carrying that group's value;
 * - `count` when `count: true` (COUNT(*), always a number);
 * - `sum_<col>` / `avg_<col>` / `min_<col>` / `max_<col>` per requested column;
 * - `countDistinct_<col>` per requested column (always a number).
 *
 * `sum_*`, `count`, and `countDistinct_*` are numbers — an empty SUM is `0`, not
 * `null`. `avg_*`/`min_*`/`max_*` are `null` over an empty set; `min_*`/`max_*`
 * otherwise mirror the column's stored type (the same representation `findMany`
 * returns for that column).
 */
export type AggregateRow = Record<string, AggregateValue>;

/**
 * Shape of an `aggregate()` call: WHERE filters (shared verbatim with
 * `findMany`/`count`), an optional GROUP BY, and the aggregate functions to
 * compute. The filter semantics (`dateFilters`/`search`/`in`/`notEq` plus the
 * `query` equality argument) are identical to `findMany`, so tenant scoping,
 * soft-delete filtering, and encrypted-field guards all apply unchanged.
 */
export interface AggregateOptions extends QueryFilters {
  /** Columns to GROUP BY. Omit for a single grand-total row over all matches. */
  groupBy?: string | string[];
  /**
   * Columns to SUM — each emits `sum_<col>` (numeric; empty set = `0`). For an exact decimal
   * field it is an exact string (empty set = `'0'` with the field's scale).
   */
  sum?: string | string[];
  /**
   * Columns to average — each emits `avg_<col>` (numeric; empty set = `null`). For an exact
   * decimal field it is PostgreSQL's `AVG(numeric)` as a string.
   */
  avg?: string | string[];
  /** Columns to take the minimum of — each emits `min_<col>`. */
  min?: string | string[];
  /** Columns to take the maximum of — each emits `max_<col>`. */
  max?: string | string[];
  /** Include `COUNT(*)` as `count` in every row. */
  count?: boolean;
  /** Columns for `COUNT(DISTINCT col)` — each emits `countDistinct_<col>` (numeric). */
  countDistinct?: string | string[];
  /**
   * Order the grouped rows. Column names may be group columns or aggregate
   * aliases (e.g. `sum_cost`, `count`). Unknown names are ignored.
   */
  orderBy?: string | Array<{ column: string; dir?: 'asc' | 'desc' }>;
  /** Default sort direction for `orderBy` (default 'desc'). */
  orderDir?: 'asc' | 'desc';
  /**
   * Max number of group rows to return, honoured as given. The read ceiling applies to group
   * rows exactly as to `findMany` rows (see {@link QueryOptions.limit}).
   */
  limit?: number;
  /** Opt this aggregate out of the read ceiling (see {@link QueryOptions.unbounded}). */
  unbounded?: boolean;
}

// ── Keyset paging ──

/**
 * One `findPage` call: the same filters as `findMany`, a page size, a sort, and the cursor
 * the previous page returned. Paging is keyset ("after this row"), not OFFSET, so a deep page
 * costs the same as the first and rows inserted meanwhile do not shift the pages.
 */
export interface PageOptions extends QueryFilters {
  /** Rows per page: a whole number from 1 to the read ceiling. */
  limit: number;
  /**
   * Sort keys. `id` is always added as the last key (in the direction of the last given key)
   * so the order is total. Every key must be a column of the entity, not encrypted, and never
   * NULL in a row the page ends on. Default: `id` ascending.
   */
  orderBy?: string | Array<{ column: string; dir?: 'asc' | 'desc' }>;
  /** Direction for a string `orderBy` and for array specs without `dir` (default 'asc'). */
  orderDir?: 'asc' | 'desc';
  /** `nextCursor` of the previous page. Omit for the first page. */
  after?: string;
  /** Narrow the SQL SELECT projection to these entity field names (keyset columns are fetched internally for cursor encoding). */
  fields?: readonly string[];
}

/** One page of a keyset read. */
export interface Page<T> {
  rows: T[];
  /**
   * Opaque cursor for the next page, or `null` when this page is the last one. A cursor only
   * fits the same sort it came from; another sort refuses it.
   */
  nextCursor: string | null;
}

// ── Conditional (CAS) update result ──
/**
 * Result of `Repository.updateWhere`. `matched` is `true` only when a row with
 * the given id satisfied EVERY predicate equality at write time; the write then
 * applied and `row` is the updated record. `matched: false` (`row: null`) means
 * the predicate lost the race (or no such id) — the caller MUST treat this as a
 * lost compare-and-set, never as a not-found error.
 */
export interface ConditionalUpdateResult<T = Record<string, any>> {
  matched: boolean;
  row: T | null;
}

// ── Repository (per-entity data access) ──
export interface Repository<
  T = Record<string, any>,
  TCreate = Record<string, any>,
  TUpdate = Record<string, any>,
> {
  findById(id: string): Promise<T | null>;
  create(data: TCreate): Promise<T>;
  /**
   * Bulk-create N records in a single INSERT. Empty arrays short-circuit to `[]` without
   * touching the database. Use for hot paths that would otherwise call `create()` in a loop
   * (typically > ~10 records). Audit: one summary row per call by default
   * (`<Entity>.createMany` with the count and a masked sample), or `{ audit: 'per-row' }` for
   * exactly the row `create()` records for each record, inserted together. Keep a call to a
   * few thousand records: one INSERT carries every column of every record as parameters.
   */
  createMany(records: TCreate[], options?: CreateManyOptions): Promise<T[]>;
  /**
   * Update one row by id. By default the whole updated row is read back and returned.
   * `{ returning: false }` reads nothing back (`RETURNING id` only, so a missing row is still
   * refused) and resolves to `undefined` (typed `unknown`): use it where the caller ignores the
   * result and the row is wide. One generic signature, so a custom repository written before
   * the option (it ignores the third argument and returns the row) still satisfies the interface.
   */
  update<O extends UpdateOptions = Record<never, never>>(
    id: string,
    updates: TUpdate,
    options?: O,
  ): Promise<UpdateResult<T, O>>;
  /**
   * Compare-and-set update: applies `updates` to the row with `id` only if the
   * row currently equals every field in `predicate` (a `null` predicate value
   * matches SQL `IS NULL`). Returns `{ matched: true, row }` on success and
   * `{ matched: false, row: null }` when no row matched — enabling single-winner
   * lease acquisition and status transitions without `SELECT … FOR UPDATE`.
   * Tenant scope and (for tenant-scoped entities) the tenant WHERE predicate are
   * applied exactly as in `update`.
   */
  /**
   * Optional so a pre-existing custom `Repository`/`DataService` implementation still
   * satisfies this interface without change. The framework's own repositories
   * (drizzle + in-memory) always provide it; features that need a compare-and-set
   * (e.g. @plumbus/chat confirmation claims) require an implementation that has it.
   */
  updateWhere?(
    id: string,
    predicate: Partial<T>,
    updates: TUpdate,
  ): Promise<ConditionalUpdateResult<T>>;
  delete(id: string): Promise<void>;
  /**
   * Delete the rows `query` and the filters match, at most `options.limit` of them, in one
   * statement (`DELETE … WHERE id IN (SELECT id … LIMIT n) AND <filters>`). Tenant scope and
   * soft delete apply as in `delete` (a soft-deleting repository sets `deletedAt`). Audited per
   * row by default, or with one summary row (`audit: 'summary'`); see {@link SetWriteAudit}.
   * Call again while `count === limit` to delete the rest in bounded batches.
   *
   * Optional, like `updateWhere`, so a custom `Repository` written before it existed still
   * satisfies this interface; the framework's repositories (drizzle + in-memory) provide it.
   */
  deleteMany?(query: Partial<T> | undefined, options: SetWriteOptions): Promise<SetWriteResult>;
  /**
   * Apply `values` to the rows `query` and the filters match, at most `options.limit` of them,
   * in one statement. `id` and `tenantId` cannot be set. `updatedAt` is set as by `update`;
   * encrypted fields are encrypted. Audited per row by default (the rows `update` writes), or
   * with one summary row; an update of `auditSilent` fields only writes none, as `update`.
   * Optional for the same reason as `deleteMany`.
   */
  updateMany?(
    query: Partial<T> | undefined,
    values: TUpdate,
    options: SetWriteOptions,
  ): Promise<SetWriteResult>;
  findMany(query?: Partial<T>, options?: QueryOptions): Promise<T[]>;
  /**
   * `findMany` that reads only `fields` (nonempty; unknown fields fail rather than
   * selecting all columns). A separate method so `findMany` stays non-generic and
   * callable on a union of repositories.
   *
   * Optional, like `updateWhere`, so a custom `Repository` implementation or mock written
   * before core 0.8.3 still satisfies this interface. The framework's own repositories
   * (drizzle + in-memory) always provide it.
   */
  findManyFields?<K extends keyof T>(
    query: Partial<T> | undefined,
    fields: readonly K[],
    options?: QueryOptions,
  ): Promise<Pick<T, K>[]>;
  count(query?: Partial<T>, options?: QueryFilters): Promise<number>;
  /**
   * Whether any row matches, without loading one (`SELECT 1 … LIMIT 1`). Same filters as
   * `count`. Optional, like `updateWhere`, so a custom `Repository` written before it existed
   * still satisfies this interface; the framework's repositories (drizzle + in-memory) provide it.
   */
  exists?(query?: Partial<T>, options?: QueryFilters): Promise<boolean>;
  /**
   * Keyset paging: one page of at most `options.limit` rows after `options.after`, in a total
   * order (`orderBy` plus `id`), and the cursor of the next page. Use it to walk a set that may
   * outgrow the read ceiling. Optional for the same reason as `exists`.
   */
  findPage?(query: Partial<T> | undefined, options: PageOptions): Promise<Page<T>>;
  /**
   * Compute SUM / AVG / MIN / MAX / COUNT / COUNT(DISTINCT) aggregates in the
   * database, optionally grouped — so callers stop loading whole tables to
   * reduce/group in memory. Filtering matches `findMany`/`count` exactly (the
   * `query` equality argument plus `dateFilters`/`search`/`in`/`notEq`), and
   * tenant scoping, soft-delete, and encrypted-field guards all apply. Without
   * `groupBy` it returns exactly one grand-total row (even over zero matches);
   * with `groupBy` it returns one row per group that has matching records. See
   * {@link AggregateRow} for the result shape.
   */
  aggregate(query?: Partial<T>, options?: AggregateOptions): Promise<AggregateRow[]>;
}

/**
 * What `createRepository` returns: a {@link Repository} whose optional methods are all present,
 * so code that builds its own data surface over the framework repository (a host's bound
 * repository, a package facade) can call `findPage`, `exists`, `findManyFields`, `updateWhere`,
 * `deleteMany` and `updateMany` without a presence check.
 */
export type FrameworkRepository<
  T = Record<string, any>,
  TCreate = Record<string, any>,
  TUpdate = Record<string, any>,
> = Repository<T, TCreate, TUpdate> &
  Required<
    Pick<
      Repository<T, TCreate, TUpdate>,
      'updateWhere' | 'findManyFields' | 'exists' | 'findPage' | 'deleteMany' | 'updateMany'
    >
  >;

// ── Data Service (all entity repositories) ──
// Uses RegisteredEntities from the type registry. When consumer apps run
// `plumbus generate`, a module augmentation populates PlumbusRegistry.entities
// with typed repository mappings. Until then, falls back to Record<string, Repository>.
export type DataService = RegisteredEntities;

// ── Transaction scope (tx-scoped data + events inside withTransaction) ──
export interface DurableDispatchEnqueueInput {
  executionId: string;
  tenantRef: string;
  definitionId: string;
  definitionVersion: string;
  stepId: string;
  correlationId: string;
  revision: number;
  tenantEpoch: number;
  stateRefId: string;
  nowIso?: string;
}

/** @internal An idempotent call inside a transaction whose result is stored on commit. */
export interface PendingIdempotentCall {
  payloadHash: string;
  principal: { userId?: string; tenantId?: string };
  /**
   * Settles once the call is decided: `completed` with its result, `failed` when it failed
   * (its claim is released), or `released` when the store answered it without running here.
   */
  result: Promise<
    | { status: 'completed'; result: unknown; correlationId: string }
    | { status: 'failed' }
    | { status: 'released' }
  >;
}

export interface DurableAcceptanceInput {
  executionId: string;
  tenantRef: string;
  definitionId: string;
  definitionVersion: string;
  firstStepId: string;
  correlationId: string;
  nowIso?: string;
}

export interface TransactionScope {
  /**
   * @internal Database handle for durable job intent within this transaction. On a lazily
   * opened scope it is `undefined` until something opened the transaction; use `acquire`.
   */
  db?: PostgresJsDatabase;
  /**
   * @internal Open the transaction if it is not open yet (a lazily opened scope) and return
   * its handle. Absent on an eagerly opened scope built by a custom runner: use `db`.
   */
  acquire?: () => Promise<PostgresJsDatabase>;
  /** @internal Whether the transaction is open (or opening). Absent means always open. */
  isOpen?: () => boolean;
  /**
   * @internal The database this transaction runs on (not the transaction), for work that
   * follows its commit: deleting the durable flow-start intent once the flow started.
   */
  planeDb?: PostgresJsDatabase;
  data: DataService;
  events: EventService;
  /**
   * Audit service bound to this transaction (writes on the transaction's connection, same
   * commit as the data). Present when the outer audit service is the framework's default
   * database-backed one; absent for a custom audit service, which keeps writing outside.
   * `failure`/`denied` records survive a rollback; `success` records roll back with it.
   */
  audit?: AuditService;
  /** Side effects queued during the transaction; run only after commit succeeds */
  deferred?: Array<() => Promise<void>>;
  /** @internal Callbacks run when the transaction rolls back (e.g. release idempotency claims). */
  rollback?: Array<() => Promise<void>>;
  /**
   * @internal Idempotent calls in this transaction whose results are stored only on commit,
   * by store key. A repeat of the key in the same transaction is answered from here, since
   * the store still holds an open claim for it. Cleared on commit and on rollback.
   */
  pendingIdempotency?: Map<string, PendingIdempotentCall>;
  /**
   * Persist-before-ack: write `execution_state` + `dispatch_outbox` in this
   * transaction. Present only when `createTransactionRunner` is given
   * `durableDispatch`.
   */
  persistAcceptance?: (
    input: DurableAcceptanceInput,
  ) => Promise<{ executionId: string; outboxId: string }>;
  /**
   * Append a `dispatch_outbox` row in this transaction (same commit as
   * domain writes). Present only when `durableDispatch` is configured.
   */
  enqueueDispatch?: (input: DurableDispatchEnqueueInput) => Promise<{ outboxId: string }>;
  /**
   * @internal Set when work inside this transaction must not be committed even if the handler
   * catches the error (a nested keyed call whose result could not be stored). The transaction
   * fails with it.
   */
  rollbackOnly?: { reason: unknown };
  /** @internal Set by `requireFlowLease`: check the flow step's claim before committing. */
  requireLease?: boolean;
}

/** How one `withTransaction` call opens its transaction. */
export interface TransactionRunOptions {
  /**
   * `'eager'` (default for a direct call): open before `fn` runs. `'lazy'`: open at the first
   * use of the scope that needs the transaction (a data write, an event, a durable flow start
   * or job, `acquire()`); reads before it run on the pool. A runner that does not know the
   * option opens eagerly, which is always correct.
   */
  begin?: 'lazy' | 'eager';
  /**
   * Longest wait for a pool connection to open the transaction, in milliseconds. Past it the
   * open fails with `DataPoolAcquireTimeoutError`. `0` or absent: no limit.
   */
  acquireTimeoutMs?: number;
}

export type WithTransactionFn = <T>(
  fn: (scope: TransactionScope) => Promise<T>,
  options?: TransactionRunOptions,
) => Promise<T>;

// ── Event Service ──
export interface EventService {
  /** @internal Rebind opaque telemetry metadata, never auth or business data. */
  withTraceparent?(traceparent?: string): EventService;
  emit<E extends RegisteredEventName>(
    eventName: E,
    payload: RegisteredEventPayloadMap[E],
  ): Promise<void>;

  /**
   * Bulk-emit N events in a single outbox INSERT plus one summary audit row.
   * Empty arrays short-circuit without touching the database. All events in
   * a single call must share the same event name so TypeScript can still
   * enforce the payload shape.
   */
  emitMany<E extends RegisteredEventName>(
    events: Array<{ eventName: E; payload: RegisteredEventPayloadMap[E] }>,
  ): Promise<void>;
}

// ── Flow Execution Handle ──
export interface FlowExecution {
  id: string;
  flowName: string;
  status: string;
}

// ── Flow Wake Result ──
/** What `ctx.flows.wake(executionId)` did. */
export interface FlowWakeResult {
  executionId: string;
  /** True when this call made the execution's delay due now. */
  woken: boolean;
  /** Why the execution was left as it was. Set when `woken` is false and the wake is not `deferred`. */
  reason?: FlowWakeSkipReason;
  /**
   * True when the call ran inside a capability transaction: the wake runs after the transaction
   * commits (so the step never runs before the data it waits for is visible), and the call
   * cannot know its outcome yet — not even a refusal. The outcome after commit is only logged,
   * through the capability's logger. A rolled-back transaction wakes nothing.
   */
  deferred?: boolean;
  /** The execution's status as the wake saw it (`pending` for a deferred wake). */
  status: string;
}

// ── Flow Description (for provider-tool exposure) ──
export interface FlowDescription {
  name: string;
  domain: string;
  description?: string;
  /**
   * Raw flow input JSON Schema (same representation as
   * `CapabilityDescription.inputSchema`). Always present; used to derive the
   * flow input-schema hash that serves as the flow's tool `targetVersion` (C4).
   */
  inputSchema: Record<string, unknown>;
  /**
   * Structured-output-normalized JSON Schema suitable as a provider tool's
   * `parameters`. `undefined` when the flow input schema cannot be represented
   * as a provider tool schema (a `ProviderJsonSchemaError` was raised).
   */
  parameters?: Record<string, unknown>;
}

// ── Flow Service ──
export interface FlowService {
  start(
    flowName: RegisteredFlowName,
    input: unknown,
    opts?: { executionId?: string; traceparent?: string },
  ): Promise<FlowExecution>;
  resume(executionId: string, signal?: unknown): Promise<void>;
  cancel(executionId: string): Promise<void>;
  /** Stop an execution without running declared compensations. */
  terminate(executionId: string): Promise<void>;
  status(executionId: string): Promise<FlowExecution>;
  /**
   * Make an execution that sleeps in a `delay` step due now, so a worker runs its next step at
   * once instead of at the scheduled time. Changes only the due time: the execution keeps its
   * stored identity, input and state, and the step runs under the identity that started the
   * flow, never the caller's. Only the caller's tenant's executions can be woken. An execution
   * that is not in a delay (a retry backoff, an event or approval wait), already due, finished,
   * or that moved on meanwhile is left alone and the result says why (`woken: false`, `reason`).
   *
   * Outside a capability transaction, any other tenant's id, an unknown id or a malformed id is
   * refused with a `notFound` error (`forbidden` for an untenanted caller where tenant data
   * planes refuse untenanted flows). Inside one — the default for actions and event handlers —
   * the wake runs after commit: the call returns `{ woken: false, deferred: true }` at once and
   * never throws a refusal; the outcome after commit, a refusal included, is only logged
   * through the capability's logger.
   */
  wake(executionId: string): Promise<FlowWakeResult>;
  /** Extend the current flow execution lease. Only effective inside a flow step handler. Throws LeaseLostError if the lease has been lost. */
  heartbeat(): Promise<void>;
  /**
   * Describe a registered flow for provider-tool exposure. Returns `undefined`
   * when the flow is not registered or when no flow registry is wired into the
   * flow service. Present only on flow services built with a registry.
   */
  describe?(flowName: string): FlowDescription | undefined;
}

// ── Job Dispatch Service ──
// ── AI Document (RAG retrieval result) ──
export interface AIDocument {
  content: string;
  source: string;
  score: number;
  metadata?: Record<string, unknown>;
}

// ── AI Stream Event ──
export interface AIStreamEvent {
  type: 'delta' | 'done' | 'error';
  /** Incremental text chunk (for delta events) */
  text?: string;
  /** Final validated data (for done events) */
  data?: Record<string, any>;
  /** Token usage from the provider (for done events) */
  usage?: AITokenUsage;
  /** Model name used (for done events) */
  model?: string;
  /** Provider name used (for done events) */
  provider?: string;
  /** Estimated cost in USD (for done events) */
  cost?: number;
  costAvailable?: boolean;
  /**
   * Provider-reported termination reason (for done events). Typical values:
   * 'stop' (natural completion), 'length' (hit max_tokens — output was
   * truncated, not compressed), 'content_filter', 'tool_calls'. Lets callers
   * distinguish "model decided to stop short" from "model wanted to continue
   * but hit a hard ceiling", which shapes how they should escalate.
   */
  finishReason?: string;
  /**
   * True when the streaming JSON-validation fallback fired — i.e. the stream
   * produced invalid JSON and ai-service re-ran the call non-streaming to
   * recover a schema-valid result. Callers can use this to detect duplicate
   * billing and to mark the output as fragile.
   */
  validationFallbackFired?: boolean;
  /** Provider tool calls surfaced on a done event when finishReason is 'tool_calls'. */
  toolCalls?: AIToolCall[];
  /** Opaque server-owned state required to continue some provider tool loops (e.g. OpenAI Responses). */
  providerState?: ProviderAssistantState;
  /** Error message (for error events) */
  error?: string;
}

// ── Token Usage ──
export interface AITokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  /** Tokens served from provider cache (charged at reduced rate). */
  cachedInputTokens?: number;
  /**
   * Tokens written to provider cache, counted inside `inputTokens` (Anthropic, OpenAI); charged
   * at 1.25× input for Claude and OpenAI GPT-5.6+, at the input rate for earlier OpenAI models.
   */
  cacheWriteTokens?: number;
  /** Tokens the model spent reasoning, when the provider reports the split; counted inside `outputTokens`. */
  reasoningTokens?: number;
}

// ── AI Tool-Calling Generation Config + Results (C1) ──

/** Tool-calling generation fields mixed into generate/generateWithUsage config. */
export interface AIGenerateConfig {
  tools?: AITool[];
  toolChoice?: AIToolChoice;
  toolExecution?: AIToolExecutionOptions;
  /** Without tools, validates the prompt by default. With tools, explicit 'prompt' validates final answers once; omitted/'none' returns raw content. */
  outputValidation?: 'prompt' | 'none';
}

/**
 * C1: flat final result — `.data` is ALWAYS present. No-tool callers receive this.
 * `finishReason` is newly added and additive; existing consumers may ignore it.
 */
export interface AIFinalGenerateResult<T = Record<string, any>> {
  // Optional so constructing a result literal (test doubles, custom AIService
  // implementations, mock AI) stays source-compatible with the pre-0.6.9 shape,
  // which had no finishReason. Readers narrow on it; the framework always sets it.
  finishReason?: 'stop' | 'length' | 'refusal' | 'other';
  data: T;
  toolCalls?: never;
  usage: AITokenUsage;
  model: string;
  provider: string;
  /** USD cost when known; legacy zero when unpriced. Check costAvailable before treating zero as free. */
  cost: number;
  /** False means cost is unknown; numeric zero is retained for compatibility. */
  costAvailable?: boolean;
}

/** C1: tool-call branch — never carries `.data`. */
export interface AIToolCallsGenerateResult {
  finishReason: 'tool_calls';
  toolCalls: AIToolCall[];
  /** Opaque server-owned state required to continue some provider tool loops. */
  providerState?: ProviderAssistantState;
  data?: never;
  usage: AITokenUsage;
  model: string;
  provider: string;
  cost: number;
  /** False means cost is unknown; numeric zero is retained for compatibility. */
  costAvailable?: boolean;
}

/** C1: only tool-enabled config returns this discriminated union (keyed on finishReason). */
export type AIToolEnabledGenerateResult<T = Record<string, any>> =
  | AIFinalGenerateResult<T>
  | AIToolCallsGenerateResult;

/** TIER-1 public back-compat alias (was `{ data; usage; model; provider; cost }`). */
export type AIGenerateResult<T = Record<string, any>> = AIFinalGenerateResult<T>;

/** Base config for generateWithUsage (existing inline fields + outputValidation). */
export interface AIGenerateWithUsageConfig {
  prompt: string;
  input: Record<string, unknown>;
  messages?: ChatMessage[];
  validation?: AIValidationOptions;
  signal?: AbortSignal;
  costContext?: AICostContext;
  seed?: number;
  outputValidation?: 'prompt' | 'none';
  /** Override the prompt/config provider for this call. */
  provider?: string;
  /** Override the prompt/config model for this call. */
  model?: string;
  /**
   * Images the model reads with the prompt (PNG, JPEG or WebP bytes; not base64). Sent before the
   * prompt text in the user turn, or added to the last user turn of `messages`. A provider whose
   * adapter does not declare `capabilities.imageInput` refuses the call with
   * `AIImageInputUnsupportedError` before anything is sent; images are never dropped. Each image
   * counts toward the request-size guard and the budget estimate by the provider's image rule.
   */
  images?: readonly AIImageInput[];
  /**
   * Override the prompt/config reasoning intent. `null` deliberately restores
   * the provider/model default by omitting reasoning controls on the wire.
   */
  reasoning?: AIReasoningConfig | null;
  /**
   * @deprecated Use `reasoning`. Retained with the legacy OpenAI-only
   * `'low' | 'medium' | 'high'` values.
   */
  reasoningEffort?: ReasoningEffort | null;
  /**
   * Override the prompt/config provider request timeout for this call, in milliseconds (see
   * `ModelConfig.timeoutMs`). A request it ends fails with a non-retryable `ProviderAPIError`
   * carrying `timeoutMs`.
   */
  timeoutMs?: number;
  /**
   * Prompt caching: explicit marks for Anthropic / Bedrock; OpenAI reads only
   * `key` / `ttl` (`prompt_cache_key` / `prompt_cache_options.ttl`).
   * Overrides the service default when set (the whole option, not per field).
   */
  cache?: AIPromptCacheOption;
}

export interface AIValidationOptions {
  /** Additional retries after the first structured-output attempt fails validation. */
  maxRetries?: number;
  /** Whether to append the previous validation error to the retry prompt. */
  feedbackOnError?: boolean;
}

/**
 * Per-call billing metadata attached to `ctx.ai.*` invocations. When the
 * framework's `onAICostRecorded` hook is installed (via
 * `ServerConfig.onAICostRecorded`) it receives this alongside the cost
 * record and can persist a ledger row scoped to the project / operation.
 *
 * All fields are optional — a missing `costContext` is a no-op, preserving
 * pre-0.3.0 behavior for consumers that haven't opted in.
 */
export interface AICostContext {
  /** Framework-owned opaque execution carrier, not content. */
  traceparent?: string;
  /** Tenant-level project this AI call belongs to (primary grouping key). */
  projectId?: string;
  /** High-level area inside the project (e.g. "interview", "documents"). */
  serviceArea?: string;
  /** Name of the operation / capability making the call. */
  operationName?: string;
  /** Entity type this AI call was operating on (for dashboards). */
  relatedEntityType?: string;
  /** Entity ID this AI call was operating on. */
  relatedEntityId?: string;
}

export type AIDecideConfig<Q extends DecisionQuestions = DecisionQuestions> = DecisionCall<Q> & {
  costContext?: AICostContext;
};
export type AIDecideResult<Q extends DecisionQuestions = DecisionQuestions> = DecisionResult<Q>;

// ── AI Service ──
export interface AIService {
  /** Bind a fresh service to the executing identity without mutating shared configuration. */
  withContext?(identity: {
    tenantId?: string;
    actor?: string;
    runId?: string;
    correlationId?: string;
    traceparent?: string;
  }): AIService;

  /** Optional runtime feature flags for cross-version integrations. */
  readonly features?: {
    /** Supports per-call `provider`, `model`, and provider-neutral `reasoning`. */
    perCallProviderModelReasoning?: true;
    typedDecisions?: true;
    /**
     * Accepts `images` on `generate`, `generateWithUsage`, `streamGenerate` and `extract`, and
     * image parts in user turns. Whether the selected provider takes them is checked per call.
     */
    imageInput?: true;
  };

  /**
   * Record provider-side spend directly when a caller already has normalized
   * cost metadata (for example voice/media adapters that do not flow through
   * token-based `generate*` helpers).
   */
  recordProviderCost(entry: AICostRecordInput, costContext?: AICostContext): Promise<void>;

  /**
   * Pre-check shared daily/per-request budgets before non-token provider work
   * such as voice STT/TTS/transport adapters.
   */
  checkProviderCostBudget(config?: { estimatedTokens?: number; estimatedCostUsd?: number }): void;

  generate(config: {
    prompt: string;
    input: Record<string, unknown>;
    /**
     * Optional native multi-turn history (`user` / `assistant` turns). When
     * set, providers receive the thread instead of a single synthesized user
     * message from the rendered prompt; the rendered description is merged into
     * `system` by the AI service. Last turn should be `user`.
     */
    messages?: ChatMessage[];
    validation?: AIValidationOptions;
    /** Abort the in-flight HTTP request to the provider when this signal fires. Defaults to ctx.signal inside flow steps. */
    signal?: AbortSignal;
    /** Per-call billing metadata forwarded to the framework `onAICostRecorded` hook. */
    costContext?: AICostContext;
    /** Deterministic sampling seed forwarded to providers that support it (OpenAI-compatible). Ignored by others. */
    seed?: number;
    /** Per-call provider override. */
    provider?: string;
    /** Per-call model override. */
    model?: string;
    /**
     * Images the model reads with the prompt (PNG, JPEG or WebP bytes; not base64). Sent before the
     * prompt text in the user turn, or added to the last user turn of `messages`. A provider whose
     * adapter does not declare `capabilities.imageInput` refuses the call with
     * `AIImageInputUnsupportedError` before anything is sent; images are never dropped. Each image
     * counts toward the request-size guard and the budget estimate by the provider's image rule.
     */
    images?: readonly AIImageInput[];
    /** Provider-neutral per-call reasoning override; `null` restores provider default. */
    reasoning?: AIReasoningConfig | null;
    /** @deprecated Use `reasoning`. */
    reasoningEffort?: ReasoningEffort | null;
    /** Per-call provider request timeout in ms; overrides the prompt's `model.timeoutMs`. */
    timeoutMs?: number;
    /**
     * Prompt caching: explicit marks for Anthropic / Bedrock; OpenAI reads only
     * `key` / `ttl` (`prompt_cache_key` / `prompt_cache_options.ttl`).
     * Overrides the service default when set (the whole option, not per field).
     */
    cache?: AIPromptCacheOption;
  }): Promise<Record<string, any>>;

  /** Like generate(), but also returns actual token usage. No tools → flat result; `.data` unconditional (C1). */
  generateWithUsage<T extends Record<string, any> = Record<string, any>>(
    config: AIGenerateWithUsageConfig & {
      tools?: undefined;
      toolChoice?: undefined;
      toolExecution?: undefined;
    },
  ): Promise<AIFinalGenerateResult<T>>;
  /** Tools enabled → discriminated union keyed on `finishReason` (C1). */
  generateWithUsage<T extends Record<string, any> = Record<string, any>>(
    config: AIGenerateWithUsageConfig & {
      tools: AITool[];
      toolChoice?: AIToolChoice;
      toolExecution?: AIToolExecutionOptions;
    },
  ): Promise<AIToolEnabledGenerateResult<T>>;

  /** Stream AI generation, yielding incremental text deltas and a final validated result */
  streamGenerate(config: {
    prompt: string;
    input: Record<string, unknown>;
    /** Same semantics as `generate({ messages })`. */
    messages?: ChatMessage[];
    /** Abort the stream when this signal fires. Defaults to ctx.signal inside flow steps. */
    signal?: AbortSignal;
    /** Per-call billing metadata forwarded to the framework `onAICostRecorded` hook. */
    costContext?: AICostContext;
    /** Deterministic sampling seed forwarded to providers that support it (OpenAI-compatible). Ignored by others. */
    seed?: number;
    /** Per-call provider override. */
    provider?: string;
    /** Per-call model override. */
    model?: string;
    /** Images for the user turn; same rules as `generate({ images })`. */
    images?: readonly AIImageInput[];
    /** Provider-neutral per-call reasoning override; `null` restores provider default. */
    reasoning?: AIReasoningConfig | null;
    /** @deprecated Use `reasoning`. */
    reasoningEffort?: ReasoningEffort | null;
    /**
     * Per-call provider request timeout in ms; overrides the prompt's `model.timeoutMs`. It
     * covers the whole stream, not just its start.
     */
    timeoutMs?: number;
    /**
     * Prompt caching: explicit marks for Anthropic / Bedrock; OpenAI reads only
     * `key` / `ttl` (`prompt_cache_key` / `prompt_cache_options.ttl`).
     * Overrides the service default when set (the whole option, not per field).
     */
    cache?: AIPromptCacheOption;
    /** Optional caller tools for providers that support streaming tool calls (e.g. OpenAI Responses). */
    tools?: AITool[];
    toolChoice?: AIToolChoice;
    toolExecution?: AIToolExecutionOptions;
  }): AsyncIterable<AIStreamEvent>;

  extract(config: {
    schema: z.ZodTypeAny;
    /** The text to extract from (may be `''` when `images` carry the content). */
    text: string;
    /** Extra instructions, sent after the framework's extraction instruction in the system prompt. */
    prompt?: string;
    input?: Record<string, unknown>;
    /**
     * Images the model reads with `text`, in the same user turn (images first). Same rules as
     * `generate({ images })`.
     */
    images?: readonly AIImageInput[];
    signal?: AbortSignal;
    /** Per-call billing metadata forwarded to the framework `onAICostRecorded` hook. */
    costContext?: AICostContext;
    /**
     * Per-call provider request timeout in ms (each validation retry gets its own); unset keeps
     * the adapter's `requestTimeout`. A request it ends fails with a non-retryable
     * `ProviderAPIError` carrying `timeoutMs`.
     */
    timeoutMs?: number;
  }): Promise<Record<string, any>>;

  classify(config: {
    labels: string[];
    text: string;
    signal?: AbortSignal;
    /** Select a registered text or decision provider; omitted keeps the text default. */
    provider?: string;
    /** Override the selected provider's model. */
    model?: string;
    /** Decision providers only: include labels at or above this probability (default 0.5). */
    threshold?: number;
    /** Per-call billing metadata forwarded to the framework `onAICostRecorded` hook. */
    costContext?: AICostContext;
    /**
     * Per-call provider request timeout in ms; unset keeps the provider's default. A text
     * provider request it ends fails with a non-retryable `ProviderAPIError` carrying
     * `timeoutMs`; a decision provider takes it as its `timeoutMs` (at most 300 000).
     */
    timeoutMs?: number;
  }): Promise<string[]>;

  /** Validated decisions with shared security, budgets, identity, and cost recording. */
  decide<const Q extends DecisionQuestions>(config: AIDecideConfig<Q>): Promise<AIDecideResult<Q>>;

  retrieve(config: {
    query: string;
    corpus?: string;
    filter?: Record<string, unknown>;
    limit?: number;
    minScore?: number;
    signal?: AbortSignal;
    /**
     * Provider request timeout in ms for embedding the query; unset keeps the adapter's
     * `requestTimeout`. A request it ends fails with a non-retryable `ProviderAPIError`
     * carrying `timeoutMs`.
     */
    timeoutMs?: number;
  }): Promise<AIDocument[]>;
}

// ── Logger Service ──
export interface ProgressService {
  report(opts: { progress: number; total?: number; message?: string }): void;
}

export interface LoggerService {
  debug(message: string, metadata?: Record<string, unknown>): void;
  info(message: string, metadata?: Record<string, unknown>): void;
  warn(message: string, metadata?: Record<string, unknown>): void;
  error(message: string, metadata?: Record<string, unknown>): void;
}

// ── Time Service ──
export interface TimeService {
  now(): Date;
}

// ── Config Service ──
export type ConfigService = RegisteredAppConfig;

// ── Capability Service (nested invocation) ──
export interface CapabilityDescription {
  name: string;
  domain: string;
  kind: string;
  inputSchema: Record<string, unknown>;
}

/** Options for {@link CapabilityService.invoke}. */
export interface CapabilityInvokeOptions {
  /**
   * Idempotency key for the nested call. The first call with a key runs and its result is
   * stored; a repeat with the same key and input returns the stored result. Requires an
   * idempotency store in the context dependencies (`idempotencyStore`).
   */
  idempotencyKey?: string;
}

export interface CapabilityService {
  invoke(
    name: RegisteredCapabilityName,
    input: unknown,
    options?: CapabilityInvokeOptions,
  ): Promise<unknown>;
  describe?(name: RegisteredCapabilityName): CapabilityDescription | undefined;
}

// ── Internal runtime metadata (not part of public SDK docs) ──
export interface ExecutionRuntimeMetadata {
  invokeCapability?: (
    name: string,
    ctx: ExecutionContext,
    input: unknown,
  ) => Promise<
    | { success: true; data: unknown }
    | {
        success: false;
        error: { code: string; message: string; metadata?: Record<string, unknown> };
      }
  >;
  resolveCapability?: (name: string) => CapabilityContract | undefined;
  capabilityStack?: readonly string[];
  correlationId?: string;
  /** Optional W3C carrier; diagnostic only, never authorization or business input. */
  traceparent?: string;
  onTelemetrySpan?: import('../observability/telemetry.js').TelemetrySpanHook;
  /** Canonical name of the capability that invoked the current handler (for nested audit/events). */
  invocationCaller?: string;
  /** @internal Mutable emit causation scope — not visible to capability handlers. */
  invocationEmitScope?: InvocationEmitScope;
  /** @internal Active transaction scope when running inside a transactional capability. */
  transactionScope?: TransactionScope;
  /**
   * @internal Post-commit deferred queue from an enclosing transactional parent.
   * Present even when the current capability does not share the parent's data/events
   * scope (e.g. nested AI), so success audits can still defer until parent commit.
   */
  deferredPostCommit?: Array<() => Promise<void>>;
  /** @internal Rollback callbacks of the enclosing transactional parent (pairs with deferredPostCommit). */
  deferredRollback?: Array<() => Promise<void>>;
  /** @internal Drizzle transaction runner wired by server/worker bootstrap. */
  withTransaction?: WithTransactionFn;
  /** Approval / human-task service used by the capability-pipeline gate. */
  approvals?: ApprovalService;
  /** Optional host gate. Revalidates after an approval wait. */
  authorizationProvider?: AuthorizationProvider;
  /** Governed prompt/policy store when createServer or the worker pool resolved one. */
  artifacts?: GovernedArtifactStore;
  /** Idempotency store used by `ctx.capabilities.invoke(name, input, { idempotencyKey })`. */
  idempotencyStore?: IdempotencyStore;
  /** @internal The flow claim the current step runs under; see `requireFlowLease`. */
  flowLease?: FlowLeaseGuard;
}

/** @internal Checks, at the end of a transaction, that the running worker still owns its step. */
export interface FlowLeaseGuard {
  /**
   * The last statement before `db`'s transaction commits: renew this worker's claim, or throw
   * `LeaseLostError` when it has passed to another worker or the step was cancelled. The renewed
   * row stays locked until the commit, so the claim cannot change in between.
   */
  assert(db: PostgresJsDatabase): Promise<void>;
  /** The flow sets `fenceWrites`: every transaction of the step is checked. */
  enforce: boolean;
}

// ── Security Service ──
export interface SecurityService {
  /** Check if the current user has a specific role */
  hasRole(role: string): boolean;
  /** Check if the current user has a specific scope */
  hasScope(scope: string): boolean;
  /** Check if the current user has all specified roles */
  hasAllRoles(roles: string[]): boolean;
  /** Check if the current user has all specified scopes */
  hasAllScopes(scopes: string[]): boolean;
  /** Throw a forbidden error if the user does not have the required role */
  requireRole(role: string): void;
  /** Throw a forbidden error if the user does not have the required scope */
  requireScope(scope: string): void;
}

// ── Context Dependencies (passed to createExecutionContext) ──
export interface ContextDependencies {
  auth: AuthContext;
  data: DataService;
  events?: EventService;
  flows?: FlowService;
  jobs?: JobDispatchService;
  ai?: AIService;
  audit?: AuditService;
  logger?: LoggerService;
  time?: TimeService;
  config?: ConfigService;
  translations?: TranslationService;
  request?: RequestMeta;
  /**
   * Cancellation signal for the whole invocation — surfaced to handlers as
   * `ctx.signal`. Hosts that already know how a call can be cancelled (an MCP
   * request abort, a per-request timeout, a background task's controller) pass
   * it here so the finished context carries it; the context is sealed at
   * construction, so a signal attached afterwards would be rejected.
   */
  signal?: AbortSignal;
  /**
   * Progress reporter surfaced to handlers as `ctx.progress`. Same rule as
   * `signal`: supply it at construction rather than assigning onto the context.
   */
  progress?: ProgressService;
  invokeCapability?: ExecutionRuntimeMetadata['invokeCapability'];
  resolveCapability?: ExecutionRuntimeMetadata['resolveCapability'];
  correlationId?: string;
  /** Optional W3C carrier; diagnostic only, never authorization or business input. */
  traceparent?: string;
  onTelemetrySpan?: import('../observability/telemetry.js').TelemetrySpanHook;
  /** @internal Wired by server/MCP bootstrap for nested event causation. */
  invocationEmitScope?: ExecutionRuntimeMetadata['invocationEmitScope'];
  /** Drizzle transaction runner — tx-scoped data + events (+ tx-bound audit for the default audit service). */
  withTransaction?: WithTransactionFn;
  approvals?: ExecutionRuntimeMetadata['approvals'];
  authorizationProvider?: ExecutionRuntimeMetadata['authorizationProvider'];
  artifacts?: ExecutionRuntimeMetadata['artifacts'];
  /**
   * Store for idempotent nested calls: `ctx.capabilities.invoke(name, input, { idempotencyKey })`.
   * Without one, passing a key throws `IdempotencyConfigError`.
   */
  idempotencyStore?: IdempotencyStore;
}

// ── Request Metadata ──
export interface RequestMeta {
  /** Client IP address (may reflect X-Forwarded-For when behind a proxy) */
  sourceIp?: string;
  /** HTTP User-Agent header */
  userAgent?: string;
}

// ── Execution Context ──
export interface ExecutionContext {
  auth: AuthContext;
  data: DataService;
  events: EventService;
  flows: FlowService;
  jobs: JobDispatchService;
  ai: AIService;
  audit: AuditService;
  errors: ErrorService;
  logger: LoggerService;
  time: TimeService;
  config: ConfigService;
  security: SecurityService;
  translations: TranslationService;
  capabilities: CapabilityService;
  /** HTTP request metadata (IP, User-Agent) — present when invoked via HTTP */
  request?: RequestMeta;
  /** @internal Runtime-only invocation state — not part of the public SDK surface. */
  __runtime?: ExecutionRuntimeMetadata;

  /** Worker process identity — present when running inside a flow worker */
  workerId?: string;

  // Flow-specific (only present inside flow step execution)
  state?: unknown;
  step?: string;
  flowId?: string;
  /**
   * The schedule tick this flow execution was started for. `scheduledFor` is when it was due,
   * which a late or caught-up run needs to know which period it covers. Undefined for flows
   * started any other way.
   */
  schedule?: { scheduledFor: Date };
  /**
   * Aborted when the current flow step is cancelled (by `flows.cancel`), when
   * the worker loses its lease on the execution, or when an SSE streaming route
   * is registered with `abortOnDisconnect: true` and the client disconnects.
   * Capability handlers should check `ctx.signal?.aborted` in long-running loops
   * and pass the signal to AI/HTTP calls (most AI helpers default `signal` to
   * `ctx.signal` automatically). Undefined otherwise.
   */
  signal?: AbortSignal;
  /**
   * Present only when running under an MCP task. Capability handlers call
   * `ctx.progress?.report({ progress, total, message })` to emit
   * `notifications/progress` to the connected MCP client.
   */
  progress?: ProgressService;
}
