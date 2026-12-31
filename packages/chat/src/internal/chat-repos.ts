import type {
  AggregateOptions,
  AggregateRow,
  ConditionalUpdateResult,
  ExecutionContext,
  QueryOptions,
} from '@plumbus/core';
import type { ChatPendingActionV2 } from '../session/pending-action-v2.js';
import type { ChatSessionRow, ChatTurnRow } from '../types/session.js';

export type ChatSessionRepo = {
  findById(id: string): Promise<ChatSessionRow | null>;
  create(data: Omit<ChatSessionRow, 'id'> & { id?: string }): Promise<ChatSessionRow>;
  update(id: string, updates: Partial<ChatSessionRow>): Promise<ChatSessionRow>;
  updateWhere(
    id: string,
    predicate: Partial<ChatSessionRow>,
    updates: Partial<ChatSessionRow>,
  ): Promise<ConditionalUpdateResult<ChatSessionRow>>;
  findMany(query?: Partial<ChatSessionRow>, options?: QueryOptions): Promise<ChatSessionRow[]>;
  findManyFields?<K extends keyof ChatSessionRow>(
    query: Partial<ChatSessionRow> | undefined,
    fields: readonly K[],
    options?: QueryOptions,
  ): Promise<Pick<ChatSessionRow, K>[]>;
};

export type ChatTurnBudgetProjection = Pick<
  ChatTurnRow,
  'sessionId' | 'tenantId' | 'role' | 'tokensIn' | 'tokensOut' | 'costUsd' | 'recordedAt'
>;

export type ChatTurnRepo = {
  create(data: Omit<ChatTurnRow, 'id'> & { id?: string }): Promise<ChatTurnRow>;
  findMany(query?: Partial<ChatTurnRow>, options?: QueryOptions): Promise<ChatTurnRow[]>;
  findManyFields?<K extends keyof ChatTurnRow>(
    query: Partial<ChatTurnRow> | undefined,
    fields: readonly K[],
    options?: QueryOptions,
  ): Promise<Pick<ChatTurnRow, K>[]>;
  count?(
    query?: Partial<ChatTurnRow>,
    options?: Pick<QueryOptions, 'dateFilters' | 'search' | 'textSearch' | 'in' | 'notEq'>,
  ): Promise<number>;
  aggregate?(query?: Partial<ChatTurnRow>, options?: AggregateOptions): Promise<AggregateRow[]>;
};

export async function countSessionTurns(
  turns: Pick<ChatTurnRepo, 'count' | 'findMany'>,
  sessionId: string,
): Promise<number> {
  return typeof turns.count === 'function'
    ? turns.count({ sessionId })
    : (await turns.findMany({ sessionId })).length;
}

type PendingTimestamp = 'expiresAt' | 'claimedAt' | 'executionStartedAt' | 'completedAt';
type StoredPendingAction = Omit<ChatPendingActionV2, PendingTimestamp> & {
  expiresAt: Date;
  claimedAt?: Date | null;
  executionStartedAt?: Date | null;
  completedAt?: Date | null;
};

export type ChatPendingActionRepo<
  Row extends { id: string; expiresAt: Date | string } = ChatPendingActionV2,
> = {
  create(data: Row): Promise<Row>;
  findById(id: string): Promise<Row | null>;
  update(id: string, data: Partial<Row>): Promise<Row>;
  updateWhere(
    id: string,
    predicate: Partial<Row>,
    updates: Partial<Row>,
  ): Promise<ConditionalUpdateResult<Row>>;
  findMany(query?: Partial<Row>, options?: QueryOptions): Promise<Row[]>;
  findManyFields?(
    query: Partial<Row>,
    fields: readonly ['id', 'expiresAt'],
  ): Promise<Pick<Row, 'id' | 'expiresAt'>[]>;
  count(query?: Partial<Row>): Promise<number>;
};

// Keep ISO strings in the conversation protocol. Drizzle's field.timestamp
// columns require Dates, including in partial writes and CAS predicates.
function toStoredPending(row: ChatPendingActionV2): StoredPendingAction;
function toStoredPending(row: Partial<ChatPendingActionV2>): Partial<StoredPendingAction>;
function toStoredPending(row: Partial<ChatPendingActionV2>): Partial<StoredPendingAction> {
  const { expiresAt, claimedAt, executionStartedAt, completedAt, ...fields } = row;
  return {
    ...fields,
    ...(expiresAt != null && { expiresAt: new Date(expiresAt) }),
    ...(claimedAt != null && { claimedAt: new Date(claimedAt) }),
    ...(executionStartedAt != null && { executionStartedAt: new Date(executionStartedAt) }),
    ...(completedAt != null && { completedAt: new Date(completedAt) }),
  };
}

function fromStoredPending(row: StoredPendingAction): ChatPendingActionV2 {
  return {
    ...row,
    expiresAt: new Date(row.expiresAt).toISOString(),
    claimedAt: row.claimedAt == null ? undefined : new Date(row.claimedAt).toISOString(),
    executionStartedAt:
      row.executionStartedAt == null ? undefined : new Date(row.executionStartedAt).toISOString(),
    completedAt: row.completedAt == null ? undefined : new Date(row.completedAt).toISOString(),
  };
}

function dataMap(ctx: ExecutionContext): Record<string, unknown> {
  return ctx.data as Record<string, unknown>;
}

export function chatSessionRepo(ctx: ExecutionContext): ChatSessionRepo {
  return dataMap(ctx).ChatSession as ChatSessionRepo;
}

export function chatTurnRepo(ctx: ExecutionContext): ChatTurnRepo {
  return dataMap(ctx).ChatTurn as ChatTurnRepo;
}

export function storedPendingActionRepo({ data }: Pick<ExecutionContext, 'data'>) {
  return (data as Record<string, unknown>)
    .ChatPendingAction as ChatPendingActionRepo<StoredPendingAction>;
}

export function chatPendingActionRepo(ctx: Pick<ExecutionContext, 'data'>): ChatPendingActionRepo {
  const repo = storedPendingActionRepo(ctx);
  const findFields = repo.findManyFields?.bind(repo);
  return {
    async create(row) {
      return fromStoredPending(await repo.create(toStoredPending(row)));
    },
    async findById(id) {
      const row = await repo.findById(id);
      return row && fromStoredPending(row);
    },
    async update(id, changes) {
      return fromStoredPending(await repo.update(id, toStoredPending(changes)));
    },
    async updateWhere(id, predicate, changes) {
      const result = await repo.updateWhere(
        id,
        toStoredPending(predicate),
        toStoredPending(changes),
      );
      return { matched: result.matched, row: result.row && fromStoredPending(result.row) };
    },
    async findMany(query, options) {
      return (await repo.findMany(query && toStoredPending(query), options)).map(fromStoredPending);
    },
    ...(findFields && {
      async findManyFields(
        query: Partial<ChatPendingActionV2>,
        fields: readonly ['id', 'expiresAt'],
      ) {
        const rows = await findFields(toStoredPending(query), fields);
        return rows.map(({ id, expiresAt }) => ({
          id,
          expiresAt: new Date(expiresAt).toISOString(),
        }));
      },
    }),
    count(query) {
      return repo.count(query && toStoredPending(query));
    },
  };
}
