import { sql } from 'drizzle-orm';
import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';

export const JobExecutionStatus = {
  Queued: 'queued',
  Running: 'running',
  Completed: 'completed',
  Failed: 'failed',
  DeadLettered: 'dead_lettered',
} as const;

export type JobExecutionStatus = (typeof JobExecutionStatus)[keyof typeof JobExecutionStatus];

export const JobExecutionSource = {
  Http: 'http',
  Mcp: 'mcp',
  Flow: 'flow',
  Schedule: 'schedule',
} as const;

export type JobExecutionSource = (typeof JobExecutionSource)[keyof typeof JobExecutionSource];

/**
 * Framework job_executions table — tracks async capability job lifecycle.
 */
export const jobExecutionsTable = pgTable(
  'job_executions',
  {
    id: uuid('id').primaryKey(),
    capabilityDomain: text('capability_domain').notNull(),
    capabilityName: text('capability_name').notNull(),
    status: text('status').notNull().default(JobExecutionStatus.Queued),
    dispatchPending: boolean('dispatch_pending').notNull().default(false),
    dispatchAfter: timestamp('dispatch_after', { withTimezone: true }).defaultNow().notNull(),
    dispatchAttempts: integer('dispatch_attempts').notNull().default(0),
    dispatchLeaseToken: uuid('dispatch_lease_token'),
    dispatchLeaseExpiresAt: timestamp('dispatch_lease_expires_at', { withTimezone: true }),
    inputJson: jsonb('input_json'),
    outputJson: jsonb('output_json'),
    errorJson: jsonb('error_json'),
    authSnapshotJson: jsonb('auth_snapshot_json'),
    tenantId: text('tenant_id'),
    traceparent: text('traceparent'),
    correlationId: text('correlation_id'),
    source: text('source').notNull().default(JobExecutionSource.Http),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  // Pending publication recovery (`publishPendingJobs`): same literal predicate, same order.
  (table) => [
    index('job_exec_dispatch_pending_idx')
      .on(table.dispatchAfter)
      .where(sql`dispatch_pending = true AND status = 'queued'`),
    // The retention sweep's scan of finished jobs (`frameworkRetention.jobExecutions`).
    index('job_exec_finished_idx')
      .on(table.completedAt)
      .where(sql`status IN ('completed', 'failed', 'dead_lettered')`),
    index('job_executions_dispatch_idx').on(
      table.dispatchPending,
      table.status,
      table.dispatchAfter,
    ),
    index('job_executions_tenant_created_idx').on(table.tenantId, table.createdAt),
  ],
);
