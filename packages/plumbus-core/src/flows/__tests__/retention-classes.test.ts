import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { describe, expect, it } from 'vitest';
import { pruneFrameworkTables, resolveFrameworkRetentionOptions } from '../retention.js';

describe('framework retention failedFlows and approvals options', () => {
  it('resolves failedFlows and approvals with default or custom keepDays', () => {
    const resolved = resolveFrameworkRetentionOptions({
      keepDays: 30,
      failedFlows: { keepDays: 90 },
      approvals: true,
    });
    expect(resolved?.failedFlows).toEqual({ keepDays: 90 });
    expect(resolved?.approvals).toEqual({ keepDays: 30 });
  });

  it('omits failedFlows and approvals when disabled or unset', () => {
    const resolved = resolveFrameworkRetentionOptions({
      keepDays: 30,
      failedFlows: false,
    });
    expect(resolved?.failedFlows).toBeUndefined();
    expect(resolved?.approvals).toBeUndefined();
  });

  it('executes bounded pruning for failedFlows and approvals when those tables exist', async () => {
    const executedSql: string[] = [];
    const db = {
      execute: async (query: { queryChunks?: unknown[] }) => {
        const text = JSON.stringify(query);
        executedSql.push(text);
        if (text.includes('array_agg')) {
          return [
            {
              db_now: new Date('2026-12-16T00:00:00.000Z'),
              present: [
                'flow_executions',
                'flow_dead_letter',
                'core_plumbus.execution_state',
                'core_plumbus.approval_request',
                'core_plumbus.approval_decision',
                'core_plumbus.human_task',
              ],
            },
          ];
        }
        return [];
      },
    } as unknown as PostgresJsDatabase;

    const result = await pruneFrameworkTables(db, {
      keepDays: 30,
      failedFlows: { keepDays: 90 },
      approvals: { keepDays: 60 },
    });

    expect(result.failedFlowExecutions).toBe(0);
    expect(result.failedDurableExecutions).toBe(0);
    expect(result.flowDeadLetters).toBe(0);
    expect(result.approvalRequests).toBe(0);
    expect(result.humanTasks).toBe(0);
    expect(result.drained).toBe(true);
    expect(executedSql.some((q) => q.includes('flow_dead_letter'))).toBe(true);
    expect(executedSql.some((q) => q.includes('approval_request'))).toBe(true);
    expect(executedSql.some((q) => q.includes('human_task'))).toBe(true);
  });
});
