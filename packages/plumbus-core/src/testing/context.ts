import type { DecisionResult } from '@plumbus/ai-decision/types';
import { type AIImageInput, describeImage } from '../ai/image-input.js';
import {
  decodeKeysetCursor,
  defaultReadCeilingPolicy,
  encodeKeysetCursor,
  evaluateInMemoryTextSearch,
  planReadBound,
  type ReadCeilingPolicy,
  resolveKeysetKeys,
  resolveSelectedFields,
  TEXT_SEARCH_MAX_QUERY_LENGTH,
} from '../data/index.js';
import {
  DataForbiddenError,
  DataInternalError,
  DataValidationError,
  PlumbusError,
} from '../errors/index.js';

// ── Test Context Builder ──
// Factory for building test-friendly ExecutionContexts with mock services.

import { buildCapabilityRuntimeDeps } from '../execution/capability-invocation.js';
import { CapabilityRegistry } from '../execution/capability-registry.js';
import { createExecutionContext } from '../execution/context-factory.js';
import {
  averageDecimals,
  compareDecimals,
  type DecimalSize,
  exactDecimalFields,
  normalizeDecimal,
  requireDecimal,
  sumDecimals,
} from '../fields/exact-decimal.js';
import type { IdempotencyStore } from '../idempotency/index.js';
import type { AuditService } from '../types/audit.js';
import type { CapabilityContract } from '../types/capability.js';
import {
  type AggregateRow,
  type AggregateValue,
  type AIDocument,
  type AIService,
  type AIToolEnabledGenerateResult,
  type ContextDependencies,
  type DataService,
  type EventService,
  type ExecutionContext,
  type FlowDescription,
  type FlowExecution,
  type FlowService,
  type FlowWakeResult,
  type LoggerService,
  type Page,
  type PageOptions,
  type ProgressService,
  type QueryOptions,
  type Repository,
  type SetWriteOptions,
  TextSearchMode,
  type TimeService,
  type UpdateOptions,
} from '../types/context.js';
import type { EntityDefinition, SearchVectorDefinition } from '../types/entity.js';
import type { FieldDescriptor } from '../types/fields.js';
import type { AuthContext } from '../types/security.js';
import { validateRecord } from './field-validation.js';

// ── Test Auth Builder ──

export interface TestAuthOptions {
  userId?: string;
  roles?: string[];
  scopes?: string[];
  tenantId?: string;
  provider?: string;
  sessionId?: string;
}

/** Create a test AuthContext with sensible defaults */
export function createTestAuth(options?: TestAuthOptions): AuthContext {
  return {
    userId: options && 'userId' in options ? options.userId : 'test-user',
    roles: options?.roles ?? ['user'],
    scopes: options?.scopes ?? [],
    tenantId: options && 'tenantId' in options ? options.tenantId : 'test-tenant',
    provider: options?.provider ?? 'test',
    sessionId: options?.sessionId,
  };
}

// ── Mock Audit ──

export interface MockAuditService extends AuditService {
  /** All recorded audit events */
  readonly records: Array<{ eventType: string; metadata?: Record<string, unknown> }>;
  /** Clear recorded audit events */
  clear(): void;
}

/** Create a mock audit service that captures all recorded events */
export function mockAudit(): MockAuditService {
  const records: Array<{ eventType: string; metadata?: Record<string, unknown> }> = [];
  return {
    records,
    async record(eventType, metadata) {
      records.push({ eventType, metadata });
    },
    clear() {
      records.length = 0;
    },
  };
}

// ── Mock Events ──

export interface MockEventService extends EventService {
  /** All emitted events */
  readonly emitted: Array<{ eventName: string; payload: unknown }>;
  /** Clear emitted events */
  clear(): void;
}

/** Create a mock event service that captures all emitted events */
export function mockEvents(): MockEventService {
  const emitted: Array<{ eventName: string; payload: unknown }> = [];
  return {
    emitted,
    async emit(eventName, payload) {
      emitted.push({ eventName, payload });
    },
    async emitMany(events) {
      for (const e of events) {
        emitted.push({ eventName: e.eventName, payload: e.payload });
      }
    },
    clear() {
      emitted.length = 0;
    },
  };
}

// ── Mock Flows ──

export interface MockFlowService extends FlowService {
  /** All started flows */
  readonly started: Array<{ flowName: string; input: unknown }>;
  /** Execution ids passed to `wake(executionId)`, in call order */
  readonly woken: string[];
  /** Clear tracked flows */
  clear(): void;
}

export interface MockFlowsOptions {
  /** Flow descriptions returned by `describe(flowName)`. */
  describe?: Record<string, FlowDescription>;
  /** Scripted `status(executionId)` results, keyed by execution id. */
  statuses?: Record<string, FlowExecution>;
  /** Scripted `wake(executionId)` results, keyed by execution id. Default: `{ woken: true, status: 'waiting' }`. */
  wakes?: Record<string, FlowWakeResult>;
}

/** Create a mock flow service that captures flow operations */
export function mockFlows(options?: MockFlowsOptions): MockFlowService {
  const started: Array<{ flowName: string; input: unknown }> = [];
  const woken: string[] = [];
  let counter = 0;
  return {
    started,
    woken,
    async start(flowName, input) {
      counter++;
      const exec: FlowExecution = { id: `flow-exec-${counter}`, flowName, status: 'running' };
      started.push({ flowName, input });
      return exec;
    },
    async resume() {},
    async cancel() {},
    async terminate() {},
    async status(executionId) {
      return (
        options?.statuses?.[executionId] ?? {
          id: executionId,
          flowName: 'unknown',
          status: 'unknown',
        }
      );
    },
    async wake(executionId) {
      woken.push(executionId);
      return options?.wakes?.[executionId] ?? { executionId, woken: true, status: 'waiting' };
    },
    async heartbeat() {},
    describe(flowName) {
      return options?.describe?.[flowName];
    },
    clear() {
      started.length = 0;
      woken.length = 0;
    },
  };
}

// ── Mock AI ──

export interface AIResponse {
  generate?: unknown;
  extract?: unknown;
  classify?: string[];
  decide?: DecisionResult;
  retrieve?: AIDocument[];
}

/** Check images like the real service does (media type matches the bytes, header readable). */
function checkMockImages(config: unknown): void {
  const images = (config as { images?: readonly AIImageInput[] } | undefined)?.images ?? [];
  images.forEach((image, index) => {
    describeImage(image, `image ${index + 1}`);
  });
}

/** JSON of a call config without image bytes (for the mock's usage estimate). */
function configSize(config: unknown): number {
  return JSON.stringify(config, (_key, value: unknown) =>
    value instanceof Uint8Array ? '' : value,
  ).length;
}

/**
 * Create a mock AI service with configurable responses. Accepts `images` on `generate`,
 * `generateWithUsage`, `streamGenerate` and `extract` (`features.imageInput`) and checks them
 * like the real service; to test a provider without image input, use
 * `createAIService({ providers: { mock: mockAIProvider({ capabilities: { imageInput: false } }) } })`.
 */
export function mockAI(responses?: AIResponse): AIService {
  return {
    features: { perCallProviderModelReasoning: true, typedDecisions: true, imageInput: true },
    decide: (async () => {
      if (!responses?.decide)
        throw new PlumbusError(
          'validation',
          'Configure mockAI({ decide: result }) for decision tests',
        );
      return structuredClone(responses.decide);
    }) as AIService['decide'],
    async recordProviderCost() {},
    checkProviderCostBudget() {},
    async generate(_config) {
      checkMockImages(_config);
      if (responses?.generate !== undefined) return responses.generate as Record<string, any>;
      return { text: 'mock-ai-response' };
    },
    generateWithUsage: (async (
      _config: Parameters<AIService['generateWithUsage']>[0],
    ): Promise<AIToolEnabledGenerateResult> => {
      checkMockImages(_config);
      const data =
        responses?.generate !== undefined
          ? (responses.generate as Record<string, any>)
          : { text: 'mock-ai-response' };
      const inputLength = configSize(_config);
      const outputStr = JSON.stringify(data);
      return {
        finishReason: 'stop',
        data,
        usage: {
          inputTokens: Math.ceil(inputLength / 4),
          outputTokens: Math.ceil(outputStr.length / 4),
          totalTokens: Math.ceil(inputLength / 4) + Math.ceil(outputStr.length / 4),
        },
        model: 'mock-model',
        provider: 'mock',
        cost: 0,
      };
    }) as AIService['generateWithUsage'],
    async *streamGenerate(_config) {
      checkMockImages(_config);
      const result =
        responses?.generate !== undefined
          ? (responses.generate as Record<string, any>)
          : { text: 'mock-ai-response' };
      const inputLength = configSize(_config);
      const outputStr = JSON.stringify(result);
      const usage = {
        inputTokens: Math.ceil(inputLength / 4),
        outputTokens: Math.ceil(outputStr.length / 4),
        totalTokens: Math.ceil(inputLength / 4) + Math.ceil(outputStr.length / 4),
      };
      yield { type: 'delta' as const, text: result.text ?? JSON.stringify(result) };
      yield {
        type: 'done' as const,
        data: result,
        usage,
        model: 'mock-model',
        provider: 'mock',
        cost: 0,
      };
    },
    async extract(_config) {
      checkMockImages(_config);
      if (responses?.extract !== undefined) return responses.extract as Record<string, any>;
      return {};
    },
    async classify() {
      if (responses?.classify !== undefined) return responses.classify;
      return ['default'];
    },
    async retrieve() {
      if (responses?.retrieve !== undefined) return responses.retrieve;
      return [];
    },
  };
}

// ── Mock Logger ──

export interface MockLoggerService extends LoggerService {
  readonly logs: Array<{
    level: 'debug' | 'info' | 'warn' | 'error';
    message: string;
    metadata?: Record<string, unknown>;
  }>;
  clear(): void;
}

/** Create a mock logger that captures all log entries silently */
export function mockLogger(): MockLoggerService {
  const logs: Array<{
    level: 'debug' | 'info' | 'warn' | 'error';
    message: string;
    metadata?: Record<string, unknown>;
  }> = [];
  return {
    logs,
    debug(message, metadata) {
      logs.push({ level: 'debug', message, metadata });
    },
    info(message, metadata) {
      logs.push({ level: 'info', message, metadata });
    },
    warn(message, metadata) {
      logs.push({ level: 'warn', message, metadata });
    },
    error(message, metadata) {
      logs.push({ level: 'error', message, metadata });
    },
    clear() {
      logs.length = 0;
    },
  };
}

// ── In-Memory Repository ──

const TEXT_SEARCH_MODES = new Set<string>(Object.values(TextSearchMode));

/** Options of {@link createInMemoryRepository}. */
export interface InMemoryRepositoryOptions {
  /** Entity name used in read-ceiling reports and errors (default `InMemory`). */
  entityName?: string;
  /** Read ceiling, as the Drizzle repository applies it (default: the framework default). */
  readCeiling?: ReadCeilingPolicy;
  /**
   * Apply the production tenant rule for this caller: other tenants' rows are invisible to
   * every read and write, created rows get this tenant, and a caller without a tenant is
   * refused. Omit for no tenant rule.
   */
  tenantScope?: { tenantId: string | undefined };
  /**
   * Exact decimal fields by name (`field.decimal({ precision, scale })`): values are checked
   * and stored as PostgreSQL would, and compared, sorted, summed and averaged exactly.
   */
  exactDecimals?: ReadonlyMap<string, DecimalSize>;
  /** Search vectors for `textSearch`, as the entity declares them (`entity.searchVectors`). */
  searchVectors?: Record<string, SearchVectorDefinition>;
}

/**
 * Create an in-memory repository for testing entity operations. Reads follow the Drizzle
 * repository: the read ceiling, an empty `in` list matching nothing, `limit` honoured exactly,
 * `exists` and keyset `findPage`.
 */
export function createInMemoryRepository<
  T extends Record<string, unknown> = Record<string, unknown>,
>(initialData?: T[], repositoryOptions: InMemoryRepositoryOptions = {}): Repository<T> {
  const entityName = repositoryOptions.entityName ?? 'InMemory';
  const readCeiling = repositoryOptions.readCeiling ?? defaultReadCeilingPolicy();
  const store = new Map<string, T>();
  let idCounter = 0;
  const tenantScope = repositoryOptions.tenantScope;
  const scopedEntity = entityName;
  const exactDecimals = repositoryOptions.exactDecimals;

  /** Exact decimals as the database stores them; one that does not fit is refused. */
  function toStored<R extends Record<string, unknown>>(row: R): R {
    if (!exactDecimals?.size) return row;
    const stored: Record<string, unknown> = { ...row };
    for (const [field, size] of exactDecimals) {
      if (stored[field] == null) continue;
      stored[field] = requireDecimal(stored[field], size, { entity: scopedEntity, field });
    }
    return stored as R;
  }

  /** A value a query compares `field` with, in the form stored values have. */
  function toComparable(field: string, value: unknown): unknown {
    const size = exactDecimals?.get(field);
    return size ? (normalizeDecimal(value, size) ?? value) : value;
  }

  /** Whether `a` sorts before (-1), with (0) or after (1) `b` in `column`. */
  function compareIn(column: string, a: any, b: any): number {
    if (exactDecimals?.has(column.replace(/^(?:sum|avg|min|max)_/, ''))) {
      if (isText(a) && isText(b)) return compareDecimals(a, b);
      // As in PostgreSQL, NULL sorts as if it were larger than every value.
      if (a == null || b == null) return a == null ? (b == null ? 0 : 1) : -1;
    }
    return a < b ? -1 : a > b ? 1 : 0;
  }

  /** As in production: a tenant-scoped entity refuses a caller without a tenant. */
  function assertTenant(operation: string): void {
    if (!tenantScope || tenantScope.tenantId) return;
    throw new DataForbiddenError(
      `Tenant context required. Tenant-scoped entity "${scopedEntity}" requires auth.tenantId`,
      { entity: scopedEntity, operation },
    );
  }

  function isVisible(row: T): boolean {
    return !tenantScope || row.tenantId === tenantScope.tenantId;
  }

  /** The stored row, if this caller may see it. */
  function visibleRow(id: string): T | undefined {
    const row = store.get(id);
    return row !== undefined && isVisible(row) ? row : undefined;
  }

  function insertRow(data: unknown): T {
    const id = (data as { id?: string }).id ?? `test-${++idCounter}`;
    const taken = store.get(id);
    if (taken !== undefined && !isVisible(taken)) {
      throw new DataInternalError(`Failed to create "${scopedEntity}" record`, {
        entity: scopedEntity,
      });
    }
    const record = {
      ...toStored(data as Record<string, unknown>),
      id,
      ...(tenantScope ? { tenantId: tenantScope.tenantId } : {}),
    } as unknown as T;
    store.set(id, record);
    return record;
  }

  if (initialData) {
    for (const item of initialData) {
      if (tenantScope && typeof item.tenantId !== 'string') {
        throw new DataValidationError(
          `Test data for tenant-scoped entity "${scopedEntity}" has a row without tenantId`,
          { entity: scopedEntity, field: 'tenantId', id: item.id },
        );
      }
      const id = (item as any).id ?? `test-${++idCounter}`;
      store.set(id, { ...toStored(item), id });
    }
  }

  /**
   * The vector, query and mode of a `textSearch`, checked as the database repository checks them.
   * `undefined` for a blank query, which filters nothing.
   */
  function resolveTextSearch(options: QueryOptions | undefined) {
    const ts = options?.textSearch;
    if (!ts) return undefined;
    const refuse = (message: string, details?: Record<string, unknown>) =>
      new DataValidationError(message, { entity: entityName, field: 'textSearch', ...details });
    const vectors = repositoryOptions.searchVectors;
    const def = vectors && Object.hasOwn(vectors, ts.vector) ? vectors[ts.vector] : undefined;
    if (!def) {
      throw refuse(`Unknown search vector "${ts.vector}" on entity "${entityName}"`, {
        vector: ts.vector,
      });
    }
    const mode = ts.mode ?? TextSearchMode.websearch;
    if (!TEXT_SEARCH_MODES.has(mode)) {
      throw refuse(`Invalid textSearch mode "${String(mode)}"`, { mode });
    }
    if (typeof ts.query !== 'string') throw refuse('textSearch.query must be a string');
    if (ts.query.includes('\u0000')) throw refuse('textSearch.query must not contain NUL bytes');
    if (ts.query.length > TEXT_SEARCH_MAX_QUERY_LENGTH) {
      throw refuse(
        `textSearch.query exceeds maximum length of ${TEXT_SEARCH_MAX_QUERY_LENGTH} characters`,
        { length: ts.query.length, maxLength: TEXT_SEARCH_MAX_QUERY_LENGTH },
      );
    }
    return ts.query.trim().length === 0 ? undefined : { def, query: ts.query, mode };
  }

  function filterRows(query?: Partial<T>, options?: QueryOptions, skipSort = false): T[] {
    const hasTenantScope = tenantScope !== undefined;
    const scopeTenantId = tenantScope?.tenantId;

    let queryEntries: Array<readonly [string, unknown]> | null = null;
    if (query) {
      const rawEntries = Object.entries(query);
      if (rawEntries.length > 0) {
        queryEntries = rawEntries.map(([key, value]) => [key, toComparable(key, value)] as const);
      }
    }

    let decimalRanges: Array<{
      field: string;
      gte: string | null;
      lte: string | null;
    }> | null = null;
    let dateRanges: Array<{
      field: string;
      gteMs: number | null;
      lteMs: number | null;
    }> | null = null;
    if (options?.dateFilters) {
      for (const [field, range] of Object.entries(options.dateFilters)) {
        if (exactDecimals?.has(field)) {
          if (decimalRanges === null) decimalRanges = [];
          decimalRanges.push({
            field,
            gte: range.gte == null ? null : String(range.gte),
            lte: range.lte == null ? null : String(range.lte),
          });
          continue;
        }
        const gteMs = range.gte
          ? range.gte instanceof Date
            ? range.gte.getTime()
            : new Date(range.gte as any).getTime()
          : null;
        const lteMs = range.lte
          ? range.lte instanceof Date
            ? range.lte.getTime()
            : new Date(range.lte as any).getTime()
          : null;
        if (gteMs !== null || lteMs !== null) {
          if (dateRanges === null) dateRanges = [];
          dateRanges.push({ field, gteMs, lteMs });
        }
      }
    }

    let inFilters: Array<{ field: string; allowed: Set<string> }> | null = null;
    if (options?.in) {
      for (const [field, vals] of Object.entries(options.in)) {
        // An empty allow-list allows nothing (the Drizzle repository compiles it to FALSE).
        if (!vals.length) return [];
        // Mirror SQL IN, which coerces query values to the column type (e.g. a numeric
        // column compared against a string param from an HTTP query): match by string
        // form, and exclude NULL/absent fields (`col IN (...)` is NULL — not TRUE — for
        // a NULL column, so those rows are dropped).
        const allowed = new Set<string>();
        for (let i = 0; i < vals.length; i++) {
          allowed.add(String(toComparable(field, vals[i])));
        }
        if (inFilters === null) inFilters = [];
        inFilters.push({ field, allowed });
      }
    }

    /** Per field, the string forms a row must not have. */
    let notInFilters: Array<{ field: string; excluded: Set<string> }> | null = null;
    if (options?.notIn) {
      for (const [field, vals] of Object.entries(options.notIn)) {
        // An empty exclusion list excludes nothing. Otherwise mirror SQL `<> ALL(...)`: values
        // compared by string form (as `in`), and a NULL/absent column makes the predicate NULL,
        // so those rows are EXCLUDED (as with `notEq`).
        if (!vals.length) continue;
        const excluded = new Set(vals.map((v) => String(toComparable(field, v))));
        if (notInFilters === null) notInFilters = [];
        notInFilters.push({ field, excluded });
      }
    }

    let notEqFilters: Array<{ field: string; value: unknown }> | null = null;
    if (options?.notEq) {
      const entries = Object.entries(options.notEq);
      if (entries.length > 0) {
        // Mirror SQL `<>`: under three-valued logic a NULL/absent column makes the
        // predicate NULL (not TRUE), so those rows are EXCLUDED — same as ne().
        notEqFilters = entries.map(([field, val]) => ({ field, value: toComparable(field, val) }));
      }
    }

    // Mirror jsonb `@>`: the column holds the value (nested objects by key, arrays by member).
    const containsFilters = options?.contains ? Object.entries(options.contains) : null;

    const searchTerm = options?.search?.term ? options.search.term.toLowerCase() : null;
    const searchCols = searchTerm !== null ? (options?.search?.columns ?? null) : null;

    let results: T[] = [];
    for (const item of store.values()) {
      if (hasTenantScope && item.tenantId !== scopeTenantId) continue;

      if (queryEntries !== null) {
        let matched = true;
        for (let i = 0; i < queryEntries.length; i++) {
          const pair = queryEntries[i] as readonly [string, unknown];
          if ((item as any)[pair[0]] !== pair[1]) {
            matched = false;
            break;
          }
        }
        if (!matched) continue;
      }

      if (decimalRanges !== null) {
        let matched = true;
        for (let i = 0; i < decimalRanges.length; i++) {
          const r = decimalRanges[i] as { field: string; gte: string | null; lte: string | null };
          const v = (item as any)[r.field];
          if (
            !isText(v) ||
            (r.gte !== null && compareDecimals(v, r.gte) < 0) ||
            (r.lte !== null && compareDecimals(v, r.lte) > 0)
          ) {
            matched = false;
            break;
          }
        }
        if (!matched) continue;
      }

      if (dateRanges !== null) {
        let matched = true;
        for (let i = 0; i < dateRanges.length; i++) {
          const r = dateRanges[i] as { field: string; gteMs: number | null; lteMs: number | null };
          const v = (item as any)[r.field];
          if (!v) {
            matched = false;
            break;
          }
          const ms = v instanceof Date ? v.getTime() : new Date(v).getTime();
          if (r.gteMs !== null && !(ms >= r.gteMs)) {
            matched = false;
            break;
          }
          if (r.lteMs !== null && !(ms <= r.lteMs)) {
            matched = false;
            break;
          }
        }
        if (!matched) continue;
      }

      if (inFilters !== null) {
        let matched = true;
        for (let i = 0; i < inFilters.length; i++) {
          const f = inFilters[i] as { field: string; allowed: Set<string> };
          const v = (item as any)[f.field];
          if (v == null || !f.allowed.has(String(v))) {
            matched = false;
            break;
          }
        }
        if (!matched) continue;
      }

      if (notInFilters !== null) {
        let matched = true;
        for (let i = 0; i < notInFilters.length; i++) {
          const f = notInFilters[i] as { field: string; excluded: Set<string> };
          const v = (item as any)[f.field];
          if (v == null || f.excluded.has(String(v))) {
            matched = false;
            break;
          }
        }
        if (!matched) continue;
      }

      if (notEqFilters !== null) {
        let matched = true;
        for (let i = 0; i < notEqFilters.length; i++) {
          const f = notEqFilters[i] as { field: string; value: unknown };
          const v = (item as any)[f.field];
          if (v == null || v === f.value) {
            matched = false;
            break;
          }
        }
        if (!matched) continue;
      }

      if (
        containsFilters !== null &&
        !containsFilters.every(([field, value]) => jsonContains((item as any)[field], value))
      ) {
        continue;
      }

      if (searchTerm !== null && searchCols !== null) {
        let matched = false;
        for (let i = 0; i < searchCols.length; i++) {
          const raw = (item as any)[searchCols[i] as string];
          if (raw != null && String(raw).toLowerCase().includes(searchTerm)) {
            matched = true;
            break;
          }
        }
        if (!matched) continue;
      }

      results.push(item);
    }

    const textSearch = resolveTextSearch(options);
    if (textSearch) {
      const scored = evaluateInMemoryTextSearch(
        results,
        textSearch.def,
        textSearch.query,
        textSearch.mode,
      );
      if (!skipSort && !options?.orderBy) {
        // Best match first, then by id, as the database repository orders them.
        const idOf = (hit: { row: T }) => String((hit.row as { id?: unknown }).id ?? '');
        scored.sort((a, b) => b.score - a.score || (idOf(a) < idOf(b) ? -1 : 1));
      }
      results = scored.map((hit) => hit.row);
    }

    if (!skipSort && options?.orderBy && results.length > 1) {
      const rawSpecs =
        typeof options.orderBy === 'string'
          ? [{ column: options.orderBy, dir: options.orderDir }]
          : options.orderBy;
      const specs = rawSpecs.map((spec) => ({
        column: spec.column,
        // Mirror SQL applyOrder: a spec that omits `dir` falls back to the
        // top-level orderDir (then defaults to desc), not straight to desc.
        dir: (spec.dir ?? options.orderDir) === 'asc' ? 1 : -1,
      }));
      results.sort((a, b) => {
        for (const spec of specs) {
          const order = compareIn(spec.column, (a as any)[spec.column], (b as any)[spec.column]);
          if (order !== 0) return order * spec.dir;
        }
        return 0;
      });
    }
    return results;
  }

  function pageRows(
    query: Partial<T> | undefined,
    options: QueryOptions | undefined,
    operation: 'findMany' | 'findManyFields',
  ): T[] {
    const bound = planReadBound(readCeiling, entityName, operation, options);
    let results = filterRows(query, options);
    if (options?.offset != null) {
      results = results.slice(Math.max(0, options.offset));
    }
    if (bound.sqlLimit !== undefined) {
      results = results.slice(0, bound.sqlLimit);
    }
    bound.check(results.length);
    return results;
  }

  /** The rows a set-based write takes: the filtered rows in its order, at most `limit`. */
  function setWriteRows(
    operation: 'deleteMany' | 'updateMany',
    query: Partial<T> | undefined,
    options: SetWriteOptions,
  ): T[] {
    if (!Number.isInteger(options?.limit) || options.limit < 1) {
      throw new PlumbusError(
        'validation',
        `${operation} needs limit: a whole number of at least 1`,
        {
          entity: entityName,
          operation,
          field: 'limit',
        },
      );
    }
    if (options.textSearch && !resolveTextSearch(options)) {
      throw new DataValidationError(`${operation}: textSearch.query must not be blank`, {
        entity: entityName,
        operation,
        field: 'textSearch',
      });
    }
    const rows = filterRows(query, {
      dateFilters: options.dateFilters,
      search: options.search,
      textSearch: options.textSearch,
      in: options.in,
      notIn: options.notIn,
      notEq: options.notEq,
      contains: options.contains,
      orderBy: options.orderBy ?? [{ column: 'id', dir: 'asc' }],
      orderDir: options.orderDir ?? 'asc',
    });
    return rows.slice(0, options.limit);
  }

  function compareKeyValues(column: string, a: unknown, b: unknown): number {
    if (exactDecimals?.has(column)) return compareIn(column, a, b);
    const av = a instanceof Date ? a.getTime() : (a as any);
    const bv = b instanceof Date ? b.getTime() : (b as any);
    if (av < bv) return -1;
    if (av > bv) return 1;
    return 0;
  }

  function findPage(query: Partial<T> | undefined, options: PageOptions): Page<T> {
    if (!Number.isInteger(options?.limit) || options.limit < 1) {
      throw new PlumbusError('validation', 'findPage needs limit: a whole number of at least 1', {
        entity: entityName,
        operation: 'findPage',
        field: 'limit',
      });
    }
    const bound = planReadBound(readCeiling, entityName, 'findPage', { limit: options.limit });
    const pageSize = bound.sqlLimit ?? options.limit;
    const keys = resolveKeysetKeys(options.orderBy, options.orderDir);
    const keyOf = (row: T) => keys.map((key) => (row as Record<string, unknown>)[key.column]);
    const order = (a: unknown[], b: unknown[]) => {
      for (let i = 0; i < keys.length; i++) {
        const c = compareKeyValues(keys[i]?.column ?? '', a[i], b[i]);
        if (c !== 0) return keys[i]?.dir === 'asc' ? c : -c;
      }
      return 0;
    };
    let rows = filterRows(query, {
      dateFilters: options.dateFilters,
      search: options.search,
      textSearch: options.textSearch,
      in: options.in,
      notIn: options.notIn,
      notEq: options.notEq,
      contains: options.contains,
    }).sort((a, b) => order(keyOf(a), keyOf(b)));
    if (options.after !== undefined) {
      const after = decodeKeysetCursor(entityName, keys, options.after);
      // NULL never compares after a value, as in SQL.
      rows = rows.filter((row) => {
        const values = keyOf(row);
        return values.every((v) => v != null) && order(values, after) > 0;
      });
    }
    const more = rows.length > pageSize;
    const page = rows.slice(0, pageSize);
    const last = page[page.length - 1];
    return {
      rows: page,
      nextCursor:
        more && last ? encodeKeysetCursor(entityName, keys, last as Record<string, unknown>) : null,
    };
  }

  return {
    async findById(id) {
      assertTenant('findById');
      return visibleRow(id) ?? null;
    },
    async create(data) {
      assertTenant('create');
      return insertRow(data);
    },
    async createMany(records, options) {
      assertTenant('createMany');
      if (
        options?.audit !== undefined &&
        options.audit !== 'per-row' &&
        options.audit !== 'summary'
      ) {
        throw new Error(`createMany audit must be 'per-row' or 'summary'`);
      }
      return records.map(insertRow);
    },
    async update(id: string, updates: Record<string, any>, options?: UpdateOptions): Promise<any> {
      assertTenant('update');
      const existing = visibleRow(id);
      if (!existing) throw new Error(`Record not found: ${id}`);
      const updated = { ...existing, ...toStored(updates as Record<string, unknown>) } as T;
      store.set(id, updated);
      return options?.returning === false ? undefined : updated;
    },
    async updateWhere(id, predicate, updates) {
      assertTenant('updateWhere');
      const existing = visibleRow(id);
      if (!existing) return { matched: false, row: null };
      const ok = Object.entries(predicate as Record<string, unknown>).every(([k, v]) => {
        const actual = (existing as Record<string, unknown>)[k];
        if (v === null) return actual === null || actual === undefined;
        return actual === toComparable(k, v);
      });
      if (!ok) return { matched: false, row: null };
      const updated = { ...existing, ...toStored(updates as Record<string, unknown>) } as T;
      store.set(id, updated);
      return { matched: true, row: updated };
    },
    async delete(id) {
      assertTenant('delete');
      if (visibleRow(id) !== undefined) store.delete(id);
    },
    async deleteMany(query, options) {
      assertTenant('deleteMany');
      const ids = setWriteRows('deleteMany', query, options).map((row) => String(row.id));
      for (const id of ids) store.delete(id);
      return { count: ids.length, ids };
    },
    async updateMany(query, values, options) {
      assertTenant('updateMany');
      for (const key of Object.keys(values as Record<string, unknown>)) {
        if (key === 'id' || key === 'tenantId') {
          throw new PlumbusError('validation', `updateMany cannot set "${key}"`, {
            entity: entityName,
            field: key,
            operation: 'updateMany',
          });
        }
      }
      if (Object.keys(values as Record<string, unknown>).length === 0) {
        throw new PlumbusError('validation', 'updateMany needs at least one value', {
          entity: entityName,
          operation: 'updateMany',
        });
      }
      const ids = setWriteRows('updateMany', query, options).map((row) => String(row.id));
      for (const id of ids) {
        const existing = store.get(id);
        if (existing) {
          store.set(id, { ...existing, ...toStored(values as Record<string, unknown>) } as T);
        }
      }
      return { count: ids.length, ids };
    },
    async findMany(query, options) {
      assertTenant('findMany');
      return pageRows(query, options, 'findMany');
    },
    async findManyFields<K extends keyof T>(
      query: Partial<T> | undefined,
      fields: readonly K[],
      options?: QueryOptions,
    ): Promise<Pick<T, K>[]> {
      assertTenant('findManyFields');
      const selected = resolveSelectedFields(fields ?? null) as string[];
      return pageRows(query, options, 'findManyFields').map(
        (row) =>
          Object.fromEntries(
            selected.map((name) => [name, (row as Record<string, unknown>)[name]]),
          ) as Pick<T, K>,
      );
    },
    async count(query, options) {
      assertTenant('count');
      return filterRows(query, options, true).length;
    },
    async exists(query, options) {
      assertTenant('exists');
      return filterRows(query, options, true).length > 0;
    },
    async findPage(query, options) {
      assertTenant('findPage');
      return findPage(query, options);
    },
    async aggregate(query, options) {
      assertTenant('aggregate');
      // Mirror the Drizzle repository's aggregate() semantics exactly, so tests
      // written against createTestContext exercise the same behavior consumers
      // get in production.
      const rows = filterRows(query, {
        dateFilters: options?.dateFilters,
        search: options?.search,
        textSearch: options?.textSearch,
        in: options?.in,
        notIn: options?.notIn,
        notEq: options?.notEq,
        contains: options?.contains,
      });

      const groupCols = toColumnArray(options?.groupBy);
      const sumCols = toColumnArray(options?.sum);
      const avgCols = toColumnArray(options?.avg);
      const minCols = toColumnArray(options?.min);
      const maxCols = toColumnArray(options?.max);
      const distinctCols = toColumnArray(options?.countDistinct);
      const wantCount = options?.count === true;

      const hasAggregate =
        wantCount ||
        sumCols.length > 0 ||
        avgCols.length > 0 ||
        minCols.length > 0 ||
        maxCols.length > 0 ||
        distinctCols.length > 0;
      if (!hasAggregate && groupCols.length === 0) {
        throw new Error('aggregate() requires at least one group column or aggregate function');
      }

      const computeRow = (
        groupRows: T[],
        keyValues: Record<string, AggregateValue>,
      ): AggregateRow => {
        const out: AggregateRow = { ...keyValues };
        const exactValues = (c: string) =>
          groupRows.map((r) => (r as any)[c]).filter((v): v is string => v != null);
        for (const c of sumCols) {
          const exact = exactDecimals?.get(c);
          if (exact) {
            out[`sum_${c}`] = sumDecimals(exactValues(c), exact.scale);
            continue;
          }
          out[`sum_${c}`] = groupRows.reduce((s, r) => s + (Number((r as any)[c]) || 0), 0);
        }
        for (const c of avgCols) {
          const exact = exactDecimals?.get(c);
          if (exact) {
            out[`avg_${c}`] = averageDecimals(exactValues(c), exact.scale);
            continue;
          }
          const nums = groupRows.map((r) => Number((r as any)[c])).filter((n) => !Number.isNaN(n));
          out[`avg_${c}`] = nums.length ? nums.reduce((a, b) => a + b, 0) / nums.length : null;
        }
        for (const c of minCols) {
          const vals = groupRows.map((r) => (r as any)[c]).filter((v) => v != null);
          out[`min_${c}`] = vals.length
            ? (vals.reduce((a, b) => (compareIn(c, b, a) < 0 ? b : a)) as AggregateValue)
            : null;
        }
        for (const c of maxCols) {
          const vals = groupRows.map((r) => (r as any)[c]).filter((v) => v != null);
          out[`max_${c}`] = vals.length
            ? (vals.reduce((a, b) => (compareIn(c, b, a) > 0 ? b : a)) as AggregateValue)
            : null;
        }
        for (const c of distinctCols) {
          out[`countDistinct_${c}`] = new Set(
            groupRows
              .map((r) => (r as any)[c])
              .filter((v) => v != null)
              .map((v) => String(v)),
          ).size;
        }
        if (wantCount) out.count = groupRows.length;
        return out;
      };

      let resultRows: AggregateRow[];
      if (groupCols.length === 0) {
        // Exactly one grand-total row, even over zero matches (like SQL).
        resultRows = [computeRow(rows, {})];
      } else {
        const groups = new Map<string, { key: Record<string, AggregateValue>; rows: T[] }>();
        for (const r of rows) {
          const k = JSON.stringify(groupCols.map((g) => (r as any)[g] ?? null));
          let group = groups.get(k);
          if (!group) {
            const key: Record<string, AggregateValue> = {};
            for (const g of groupCols) key[g] = (r as any)[g] ?? null;
            group = { key, rows: [] };
            groups.set(k, group);
          }
          group.rows.push(r);
        }
        resultRows = [...groups.values()].map((g) => computeRow(g.rows, g.key));
      }

      if (options?.orderBy) {
        const specs =
          typeof options.orderBy === 'string'
            ? [{ column: options.orderBy, dir: options.orderDir }]
            : options.orderBy;
        resultRows.sort((a, b) => {
          for (const spec of specs) {
            const dir = (spec.dir ?? options.orderDir) === 'asc' ? 1 : -1;
            const av = a[spec.column];
            const bv = b[spec.column];
            if (av == null && bv == null) continue;
            if (av == null) return 1 * dir;
            if (bv == null) return -1 * dir;
            const order = compareIn(spec.column, av, bv);
            if (order !== 0) return order * dir;
          }
          return 0;
        });
      }
      const bound = planReadBound(readCeiling, entityName, 'aggregate', options);
      if (bound.sqlLimit !== undefined) {
        resultRows = resultRows.slice(0, bound.sqlLimit);
      }
      bound.check(resultRows.length);
      return resultRows;
    },
  };
}

function isText(value: unknown): value is string {
  return typeof value === 'string';
}

/** Normalize a string | string[] | undefined column spec to a string[]. */
function toColumnArray(value?: string | string[]): string[] {
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
}

/**
 * PostgreSQL's jsonb containment (`haystack @> needle`): an object contains another when every
 * key of the needle is in it with a contained value; an array contains another when every
 * element of the needle is contained by some element; an array also contains a bare scalar it
 * holds; scalars contain only an equal scalar.
 */
function jsonContains(haystack: unknown, needle: unknown): boolean {
  if (Array.isArray(haystack)) {
    if (Array.isArray(needle)) {
      return needle.every((n) => haystack.some((h) => jsonContains(h, n)));
    }
    if (needle !== null && typeof needle === 'object') return false;
    return haystack.some((h) => !Array.isArray(h) && jsonContains(h, needle));
  }
  if (haystack !== null && typeof haystack === 'object') {
    if (needle === null || typeof needle !== 'object' || Array.isArray(needle)) return false;
    return Object.entries(needle as Record<string, unknown>).every(
      ([key, value]) =>
        key in (haystack as Record<string, unknown>) &&
        jsonContains((haystack as Record<string, unknown>)[key], value),
    );
  }
  if (Array.isArray(needle) || (needle !== null && typeof needle === 'object')) return false;
  return haystack === needle;
}

// ── Validating Repository Wrapper ──

function withFieldValidation<T extends Record<string, unknown>>(
  repo: Repository<T>,
  entityName: string,
  fields: Record<string, FieldDescriptor>,
): Repository<T> {
  function check(data: Record<string, unknown>) {
    const errors = validateRecord(entityName, fields, data);
    if (errors.length > 0) {
      const details = errors
        .map(
          (e) =>
            `  ${e.field}: expected ${e.expected}, got ${e.actual} (${JSON.stringify(e.value)})`,
        )
        .join('\n');
      throw new Error(`Test data validation failed for ${entityName}:\n${details}`);
    }
  }

  return {
    findById: (id) => repo.findById(id),
    async create(data) {
      check(data as Record<string, unknown>);
      return repo.create(data);
    },
    async createMany(records, options) {
      for (const data of records) {
        check(data as Record<string, unknown>);
      }
      return repo.createMany(records, options);
    },
    async update(id: string, updates: Record<string, any>, options?: UpdateOptions): Promise<any> {
      check(updates as Record<string, unknown>);
      return repo.update(id, updates, options);
    },
    async updateWhere(id, predicate, updates) {
      check(updates as Record<string, unknown>);
      if (!repo.updateWhere) {
        throw new Error('updateWhere is not supported by the wrapped repository');
      }
      return repo.updateWhere(id, predicate, updates);
    },
    delete: (id) => repo.delete(id),
    deleteMany: (query, options) => {
      if (!repo.deleteMany)
        throw new Error('deleteMany is not supported by the wrapped repository');
      return repo.deleteMany(query, options);
    },
    async updateMany(query, values, options) {
      check(values as Record<string, unknown>);
      if (!repo.updateMany)
        throw new Error('updateMany is not supported by the wrapped repository');
      return repo.updateMany(query, values, options);
    },
    findMany: (query, options) => repo.findMany(query, options),
    findManyFields: (query, fields, options) => {
      if (!repo.findManyFields) {
        throw new Error('findManyFields is not supported by the wrapped repository');
      }
      return repo.findManyFields(query, fields, options);
    },
    count: (query, options) => repo.count(query, options),
    exists: (query, options) => {
      if (!repo.exists) throw new Error('exists is not supported by the wrapped repository');
      return repo.exists(query, options);
    },
    findPage: (query, options) => {
      if (!repo.findPage) throw new Error('findPage is not supported by the wrapped repository');
      return repo.findPage(query, options);
    },
    aggregate: (query, options) => repo.aggregate(query, options),
  };
}

// ── WeakMap Caches for Derived Test Harness Metadata ──
// Caches read-only derived maps/registries keyed by array identity, with snapshot
// validation so mutated arrays or non-frozen definitions never return stale data.

interface CachedEntityMeta {
  immutable: boolean;
  elementsFrozen: boolean;
  snapshot: EntityDefinition[];
  names: string[];
  tenantScopedFlags: boolean[];
  fieldsRefs: Record<string, FieldDescriptor>[];
  tenantScoped: ReadonlySet<string>;
  fieldMap: ReadonlyMap<string, Record<string, FieldDescriptor>>;
  exactDecimalsMap: Map<string, ReadonlyMap<string, DecimalSize>>;
}

const entityMetaCache = new WeakMap<EntityDefinition[], CachedEntityMeta>();

function isCachedEntityMetaValid(defs: EntityDefinition[], cached: CachedEntityMeta): boolean {
  if (cached.immutable) return true;
  const snap = cached.snapshot;
  if (defs.length !== snap.length) return false;
  if (cached.elementsFrozen) {
    for (let i = 0; i < snap.length; i++) {
      if (defs[i] !== snap[i]) return false;
    }
    return true;
  }
  for (let i = 0; i < snap.length; i++) {
    const e = defs[i];
    if (
      !e ||
      e !== snap[i] ||
      e.name !== cached.names[i] ||
      (e.tenantScoped === true) !== cached.tenantScopedFlags[i] ||
      e.fields !== cached.fieldsRefs[i]
    ) {
      return false;
    }
  }
  return true;
}

function getCachedEntityMeta(defs: EntityDefinition[]): CachedEntityMeta {
  const existing = entityMetaCache.get(defs);
  if (existing && isCachedEntityMetaValid(defs, existing)) {
    return existing;
  }
  const len = defs.length;
  const snapshot = new Array<EntityDefinition>(len);
  const names = new Array<string>(len);
  const tenantScopedFlags = new Array<boolean>(len);
  const fieldsRefs = new Array<Record<string, FieldDescriptor>>(len);
  const tenantScoped = new Set<string>();
  const fieldMap = new Map<string, Record<string, FieldDescriptor>>();
  let elementsFrozen = true;

  for (let i = 0; i < len; i++) {
    const e = defs[i] as EntityDefinition;
    snapshot[i] = e;
    names[i] = e.name;
    const isScoped = e.tenantScoped === true;
    tenantScopedFlags[i] = isScoped;
    fieldsRefs[i] = e.fields;
    if (elementsFrozen && (!Object.isFrozen(e) || !Object.isFrozen(e.fields))) {
      elementsFrozen = false;
    }
    if (isScoped) tenantScoped.add(e.name);
    fieldMap.set(e.name, e.fields);
  }

  const cached: CachedEntityMeta = {
    immutable: elementsFrozen && Object.isFrozen(defs),
    elementsFrozen,
    snapshot,
    names,
    tenantScopedFlags,
    fieldsRefs,
    tenantScoped,
    fieldMap,
    exactDecimalsMap: new Map(),
  };
  entityMetaCache.set(defs, cached);
  return cached;
}

interface CachedCapabilityRegistry {
  immutable: boolean;
  elementsFrozen: boolean;
  snapshot: CapabilityContract[];
  domains: string[];
  names: string[];
  registry: CapabilityRegistry;
  runtimeDeps: ReturnType<typeof buildCapabilityRuntimeDeps>;
}

const capabilityRegistryCache = new WeakMap<CapabilityContract[], CachedCapabilityRegistry>();

function isCachedCapabilityRegistryValid(
  caps: CapabilityContract[],
  cached: CachedCapabilityRegistry,
): boolean {
  if (cached.immutable) return true;
  const snap = cached.snapshot;
  if (caps.length !== snap.length) return false;
  if (cached.elementsFrozen) {
    for (let i = 0; i < snap.length; i++) {
      if (caps[i] !== snap[i]) return false;
    }
    return true;
  }
  for (let i = 0; i < snap.length; i++) {
    const c = caps[i];
    if (!c || c !== snap[i] || c.domain !== cached.domains[i] || c.name !== cached.names[i]) {
      return false;
    }
  }
  return true;
}

/** @internal Shared WeakMap-backed CapabilityRegistry cache for test harness helpers. */
export function getCachedCapabilityRegistry(capabilities: CapabilityContract[]): {
  registry: CapabilityRegistry;
  runtimeDeps: ReturnType<typeof buildCapabilityRuntimeDeps>;
} {
  const existing = capabilityRegistryCache.get(capabilities);
  if (existing && isCachedCapabilityRegistryValid(capabilities, existing)) {
    return existing;
  }
  const registry = new CapabilityRegistry();
  registry.registerAll(capabilities);
  const len = capabilities.length;
  const snapshot = new Array<CapabilityContract>(len);
  const domains = new Array<string>(len);
  const names = new Array<string>(len);
  let elementsFrozen = true;
  for (let i = 0; i < len; i++) {
    const c = capabilities[i] as CapabilityContract;
    snapshot[i] = c;
    domains[i] = c.domain;
    names[i] = c.name;
    if (elementsFrozen && !Object.isFrozen(c)) {
      elementsFrozen = false;
    }
  }
  const cached: CachedCapabilityRegistry = {
    immutable: elementsFrozen && Object.isFrozen(capabilities),
    elementsFrozen,
    snapshot,
    domains,
    names,
    registry,
    runtimeDeps: buildCapabilityRuntimeDeps(registry),
  };
  capabilityRegistryCache.set(capabilities, cached);
  return cached;
}

// ── Test Data Service ──

/** Options of {@link createTestData}. */
export interface CreateTestDataOptions {
  /** Apply the tenant rule for this caller to entities declared `tenantScoped: true`. */
  tenantScope?: { tenantId: string | undefined };
  /** Read ceiling of every repository (default: the framework default). */
  readCeiling?: ReadCeilingPolicy;
}

/** Create a test DataService from a map of entity name → initial records */
export function createTestData(
  data?: Record<string, Record<string, unknown>[]>,
  entityDefs?: EntityDefinition[],
  options?: CreateTestDataOptions,
): DataService {
  const tenantScope = options?.tenantScope;
  const entityMeta = entityDefs ? getCachedEntityMeta(entityDefs) : null;
  const fieldMap = entityMeta?.fieldMap ?? null;
  const dataService: DataService = {};

  /** With the tenant rule on, data of an unknown entity cannot be judged: refuse it. */
  function undeclared(name: string): DataValidationError {
    return new DataValidationError(
      `enforceTenantScope: "${name}" is not in entities, so it is unknown whether it is tenant-scoped. Add its definition.`,
      { entity: name, field: 'entities' },
    );
  }

  function makeRepo(name: string, records?: Record<string, unknown>[]): Repository {
    if (tenantScope && !fieldMap?.has(name)) {
      if (records) throw undeclared(name);
      return new Proxy({} as Repository, {
        get: (_target, method) =>
          typeof method === 'string' && method !== 'then'
            ? () => Promise.reject(undeclared(name))
            : undefined,
      });
    }
    const fields = fieldMap?.get(name);
    let exactDecimals: ReadonlyMap<string, DecimalSize> | undefined;
    if (fields) {
      if (entityMeta && Object.isFrozen(fields)) {
        exactDecimals = entityMeta.exactDecimalsMap.get(name);
        if (!exactDecimals) {
          exactDecimals = exactDecimalFields(fields);
          entityMeta.exactDecimalsMap.set(name, exactDecimals);
        }
      } else {
        exactDecimals = exactDecimalFields(fields);
      }
    }
    const searchVectors = entityDefs?.filter((e) => e.name === name).pop()?.searchVectors;
    const repo = createInMemoryRepository(records, {
      entityName: name,
      ...(searchVectors ? { searchVectors } : {}),
      readCeiling: options?.readCeiling,
      ...(tenantScope && entityMeta?.tenantScoped.has(name) ? { tenantScope } : {}),
      ...(exactDecimals ? { exactDecimals } : {}),
    });
    return fields ? withFieldValidation(repo, name, fields) : repo;
  }

  if (data) {
    for (const [name, records] of Object.entries(data)) {
      dataService[name] = makeRepo(name, records);
    }
  }
  return new Proxy(dataService, {
    get(target, prop) {
      if (typeof prop !== 'string') return undefined;
      if (!target[prop]) {
        target[prop] = makeRepo(prop);
      }
      return target[prop];
    },
  });
}

// ── Fixed Time Service ──

/** Create a time service that returns a fixed date (useful for deterministic tests) */
export function fixedTime(date?: Date): TimeService {
  const fixed = date ?? new Date('2025-01-01T00:00:00Z');
  return { now: () => fixed };
}

// ── Create Test Context ──

export interface TestContextOptions {
  auth?: TestAuthOptions;
  data?: Record<string, Record<string, unknown>[]>;
  /** Entity definitions for field-type validation on writes. */
  entities?: EntityDefinition[];
  /**
   * Keep tenants apart in `ctx.data`, as in production: entities declared `tenantScoped: true`
   * only show and change rows of `auth.tenantId`. Needs `entities`, which say what is
   * tenant-scoped. Default `false`: every row is visible to every tenant, so a test without
   * it proves nothing about tenant isolation.
   */
  enforceTenantScope?: boolean;
  /**
   * With `enforceTenantScope`, act as a caller that may cross tenants. `runCapability` sets it
   * for capabilities with `access.tenantScoped: false`, as the server does.
   */
  bypassTenantScope?: boolean;
  progress?: ProgressService;
  events?: EventService;
  flows?: FlowService;
  ai?: AIService | AIResponse;
  audit?: AuditService;
  logger?: LoggerService;
  time?: TimeService | Date;
  config?: Record<string, unknown>;
  /**
   * Read ceiling of the in-memory repositories (default: 1000 rows, `warn`). Pass
   * `createReadCeilingPolicy({ mode: 'error' })` to make an over-ceiling read fail the test.
   */
  readCeiling?: ReadCeilingPolicy;
  /** Register capabilities for nested ctx.capabilities.invoke in tests. */
  capabilities?: CapabilityContract[];
  /** Store for `ctx.capabilities.invoke(name, input, { idempotencyKey })` in tests. */
  idempotencyStore?: IdempotencyStore;
}

/**
 * Create a fully configured test execution context.
 * All services default to mocks. Override any service via options.
 */
export function createTestContext(options?: TestContextOptions): ExecutionContext {
  const aiService: AIService =
    options?.ai && typeof (options.ai as AIService).generate === 'function'
      ? (options.ai as AIService)
      : mockAI(options?.ai as AIResponse | undefined);

  const timeService: TimeService =
    options?.time instanceof Date ? fixedTime(options.time) : (options?.time ?? fixedTime());

  const capRuntime =
    options?.capabilities && options.capabilities.length > 0
      ? getCachedCapabilityRegistry(options.capabilities).runtimeDeps
      : {};

  const auth = createTestAuth(options?.auth);
  if (options?.enforceTenantScope && !options.entities) {
    throw new PlumbusError(
      'validation',
      'enforceTenantScope needs entities: the entity definitions say which data is tenant-scoped',
      { field: 'entities' },
    );
  }
  const keepTenantsApart =
    options?.enforceTenantScope === true && options.bypassTenantScope !== true;

  const deps: ContextDependencies = {
    auth,
    data: createTestData(options?.data, options?.entities, {
      readCeiling: options?.readCeiling,
      ...(keepTenantsApart ? { tenantScope: { tenantId: auth.tenantId } } : {}),
    }),
    events: options?.events ?? mockEvents(),
    flows: options?.flows ?? mockFlows(),
    ai: aiService,
    audit: options?.audit ?? mockAudit(),
    logger: options?.logger ?? mockLogger(),
    time: timeService,
    config: options?.config ?? {},
    progress: options?.progress ?? { report: () => {} },
    ...(options?.idempotencyStore ? { idempotencyStore: options.idempotencyStore } : {}),
    ...capRuntime,
  };

  // Test fixtures legitimately configure a context after construction (ctx.time, ctx.events,
  // ctx.request, ctx.auth). The production factory seals the container to stop in-process code
  // fabricating an actor; that property lives on the real path. Here we return a writable
  // container over the same sealed `auth`, so authority still cannot be mutated in place while
  // fixtures stay configurable.
  return { ...createExecutionContext(deps) };
}
