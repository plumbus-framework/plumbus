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
  'sessionId' | 'role' | 'tokensIn' | 'tokensOut' | 'costUsd' | 'recordedAt'
>;

export type ChatTurnRepo = {
  create(data: Omit<ChatTurnRow, 'id'> & { id?: string }): Promise<ChatTurnRow>;
  createMany?(records: Array<Omit<ChatTurnRow, 'id'> & { id?: string }>): Promise<ChatTurnRow[]>;
  findMany(query?: Partial<ChatTurnRow>, options?: QueryOptions): Promise<ChatTurnRow[]>;
  findManyFields?<K extends keyof ChatTurnRow>(
    query: Partial<ChatTurnRow> | undefined,
    fields: readonly K[],
    options?: QueryOptions,
  ): Promise<Pick<ChatTurnRow, K>[]>;
  count(
    query?: Partial<ChatTurnRow>,
    options?: Pick<QueryOptions, 'dateFilters' | 'search' | 'textSearch' | 'in' | 'notEq'>,
  ): Promise<number>;
  aggregate?(query?: Partial<ChatTurnRow>, options?: AggregateOptions): Promise<AggregateRow[]>;
};

export type ChatPendingActionRepo = {
  create(data: ChatPendingActionV2): Promise<ChatPendingActionV2>;
  findById(id: string): Promise<ChatPendingActionV2 | null>;
  update(id: string, data: Partial<ChatPendingActionV2>): Promise<ChatPendingActionV2>;
  updateWhere(
    id: string,
    predicate: Partial<ChatPendingActionV2>,
    updates: Partial<ChatPendingActionV2>,
  ): Promise<ConditionalUpdateResult<ChatPendingActionV2>>;
  updateMany?(
    query: Partial<ChatPendingActionV2>,
    updates: Partial<ChatPendingActionV2>,
    options?: Pick<QueryOptions, 'dateFilters' | 'in' | 'notEq'>,
  ): Promise<number | unknown>;
  findMany(
    query?: Partial<ChatPendingActionV2>,
    options?: QueryOptions,
  ): Promise<ChatPendingActionV2[]>;
  findManyFields?<K extends keyof ChatPendingActionV2>(
    query: Partial<ChatPendingActionV2> | undefined,
    fields: readonly K[],
    options?: QueryOptions,
  ): Promise<Pick<ChatPendingActionV2, K>[]>;
  count(
    query?: Partial<ChatPendingActionV2>,
    options?: Pick<QueryOptions, 'dateFilters' | 'search' | 'textSearch' | 'in' | 'notEq'>,
  ): Promise<number>;
};

function dataMap(ctx: ExecutionContext): Record<string, unknown> {
  return ctx.data as Record<string, unknown>;
}

export function chatSessionRepo(ctx: ExecutionContext): ChatSessionRepo {
  return dataMap(ctx).ChatSession as ChatSessionRepo;
}

export function chatTurnRepo(ctx: ExecutionContext): ChatTurnRepo {
  return dataMap(ctx).ChatTurn as ChatTurnRepo;
}

export function chatPendingActionRepo(ctx: ExecutionContext): ChatPendingActionRepo {
  return dataMap(ctx).ChatPendingAction as ChatPendingActionRepo;
}
