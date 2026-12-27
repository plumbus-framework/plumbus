// Spine claim loop: the existing FOR UPDATE SKIP LOCKED pattern from
// flows/engine.ts, pointed at opaque_dispatch. Lease lives on the spine row only.

import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { createOpaqueDispatchRecord } from './opaque-dispatch.js';
import { type OpaqueDispatchRecord, SpineDeliveryState } from './types.js';

function getRowsAffected(result: unknown): number {
  const r = result as { rowCount?: unknown; count?: unknown; length?: unknown } | null | undefined;
  if (typeof r?.rowCount === 'number') return r.rowCount;
  if (typeof r?.count === 'number') return r.count;
  if (typeof r?.length === 'number') return r.length;
  return 0;
}

function asRows(result: unknown): Record<string, unknown>[] {
  if (Array.isArray(result)) return result as Record<string, unknown>[];
  return [];
}

function toIso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string') return value;
  throw new Error(`expected timestamptz, got ${typeof value}`);
}

export function spineRowFromSql(row: Record<string, unknown>): OpaqueDispatchRecord {
  return createOpaqueDispatchRecord({
    dispatchId: String(row.dispatch_id),
    tenantRouteId: String(row.tenant_route_id),
    executionId: String(row.execution_id),
    definitionId: String(row.definition_id),
    definitionVersion: String(row.definition_version),
    stepId: String(row.step_id),
    tenantExecutionStateRefId: String(row.tenant_execution_state_ref_id),
    expectedRevision: Number(row.expected_revision),
    tenantEpoch: Number(row.tenant_epoch),
    workClassId: String(row.work_class_id),
    priorityClassId: String(row.priority_class_id),
    deliveryState: row.delivery_state as OpaqueDispatchRecord['deliveryState'],
    attempt: Number(row.attempt),
    notBefore: toIso(row.not_before),
    leaseRefId: row.lease_ref_id == null ? undefined : String(row.lease_ref_id),
    leaseExpiresAt: row.lease_expires_at == null ? undefined : toIso(row.lease_expires_at),
    privacySafeFailureCategoryId:
      row.privacy_safe_failure_category_id == null
        ? undefined
        : String(row.privacy_safe_failure_category_id),
    correlationId: String(row.correlation_id),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  });
}

/**
 * Which hints a claim may take, with the states as SQL literals: `opaque_dispatch_runnable_idx`
 * is partial on `delivery_state IN ('ready', 'retry-scheduled', 'leased')`, and Postgres uses a
 * partial index only when it can prove the query implies its predicate — which it cannot do
 * from bind parameters under a generic prepared plan.
 */
const CLAIMABLE_HINT_PREDICATE = sql.raw(`(
          delivery_state = '${SpineDeliveryState.Ready}'
          OR delivery_state = '${SpineDeliveryState.RetryScheduled}'
          OR (delivery_state = '${SpineDeliveryState.Leased}' AND lease_expires_at < now())
        )`);

export interface SpineClaimOptions {
  workerId: string;
  leaseDurationMs: number;
  limit?: number;
  /** Executions this worker released recently and must not take again yet. */
  excludeExecutionIds?: readonly string[];
  /** Leave hints of these tenant routes for another claim (a tenant at its limit). */
  excludeTenantRouteIds?: readonly string[];
  /** Leave hints of these definition ids (flow names) for another claim (a flow at its limit). */
  excludeDefinitionIds?: readonly string[];
  /**
   * Running execution counts per tenant route (fair scheduling). Hints of routes with fewer
   * running executions are claimed first (routes absent from this map count as 0), then oldest
   * first — in a single SQL query.
   */
  tenantRouteRunningCounts?: Readonly<Record<string, number>>;
}

/**
 * `AND NOT (column = ANY(values))`, or nothing for an empty list. The list goes as one array
 * parameter (`sql.param`): interpolated bare, drizzle expands an array into a `($1, $2)` tuple,
 * which `::text[]` cannot cast (`malformed array literal` / `cannot cast type record`).
 */
function excluding(column: string, values: readonly string[] | undefined) {
  return values && values.length > 0
    ? sql`AND NOT (${sql.raw(column)} = ANY(${sql.param([...values])}::text[]))`
    : sql``;
}

export interface SpineLeaseOptions {
  dispatchId: string;
  workerId: string;
  leaseDurationMs: number;
}

/**
 * Claim ready (or lease-expired) spine rows. Concurrent callers each get
 * different rows because of FOR UPDATE SKIP LOCKED.
 */
export async function claimSpineDispatch(
  db: PostgresJsDatabase,
  options: SpineClaimOptions,
): Promise<OpaqueDispatchRecord[]> {
  const limit = options.limit ?? 50;
  const leaseDurationInterval = `${options.leaseDurationMs} milliseconds`;
  const fairEntries = options.tenantRouteRunningCounts
    ? Object.entries(options.tenantRouteRunningCounts).filter(([, count]) => count > 0)
    : [];
  const orderBy =
    fairEntries.length > 0
      ? sql`ORDER BY COALESCE((${sql.param(fairEntries.map(([, count]) => count))}::int[])[array_position(${sql.param(fairEntries.map(([route]) => route))}::text[], tenant_route_id)], 0) ASC, created_at ASC`
      : sql`ORDER BY created_at`;
  const result = await db.execute(sql`
    UPDATE opaque_dispatch
    SET delivery_state = ${SpineDeliveryState.Leased},
        lease_ref_id = ${options.workerId},
        lease_expires_at = now() + ${leaseDurationInterval}::interval,
        attempt = attempt + 1,
        updated_at = now()
    WHERE dispatch_id IN (
      SELECT dispatch_id
      FROM opaque_dispatch
      WHERE not_before <= now()
        AND ${CLAIMABLE_HINT_PREDICATE}
        ${excluding('execution_id', options.excludeExecutionIds)}
        ${excluding('tenant_route_id', options.excludeTenantRouteIds)}
        ${excluding('definition_id', options.excludeDefinitionIds)}
      ${orderBy}
      FOR UPDATE SKIP LOCKED
      LIMIT ${limit}
    )
    RETURNING *
  `);
  return asRows(result).map(spineRowFromSql);
}

/**
 * Extend one leased spine hint only while the same worker still owns it.
 * A zero-row result is lease loss, not a transient database failure.
 */
export async function extendSpineDispatchLease(
  db: PostgresJsDatabase,
  options: SpineLeaseOptions,
): Promise<boolean> {
  const leaseDurationInterval = `${options.leaseDurationMs} milliseconds`;
  const result = await db.execute(sql`
    UPDATE opaque_dispatch
    SET lease_expires_at = now() + ${leaseDurationInterval}::interval,
        updated_at = now()
    WHERE dispatch_id = ${options.dispatchId}
      AND delivery_state = ${SpineDeliveryState.Leased}
      AND lease_ref_id = ${options.workerId}
  `);
  return getRowsAffected(result) > 0;
}

/**
 * Lease a hint again for the worker that holds its execution, whoever leases it now. Another
 * worker (or another runner slot) can lease a hint the outbox pump published just before the
 * owner did; it finds the execution's row leased and hands the hint back. The caller must hold
 * that row's lease. Refused for a finished hint and for one a tenant-epoch bump replaced.
 */
export async function retakeSpineDispatchLease(
  db: PostgresJsDatabase,
  options: SpineLeaseOptions & { tenantEpoch: number },
): Promise<boolean> {
  const leaseDurationInterval = `${options.leaseDurationMs} milliseconds`;
  const result = await db.execute(sql`
    UPDATE opaque_dispatch
    SET delivery_state = ${SpineDeliveryState.Leased},
        lease_ref_id = ${options.workerId},
        lease_expires_at = now() + ${leaseDurationInterval}::interval,
        updated_at = now()
    WHERE dispatch_id = ${options.dispatchId}
      AND tenant_epoch = ${options.tenantEpoch}
      AND delivery_state NOT IN (
        ${SpineDeliveryState.Acknowledged}, ${SpineDeliveryState.DeadLettered}
      )
  `);
  return getRowsAffected(result) > 0;
}

/**
 * Hand a leased hint back without running its step — its worker is shutting down between
 * steps, or lacks the definition the step needs. Only the holder may release it. The hint is
 * claimable again from `notBefore` (default: as soon as now). The claim that is handed back
 * does not count as an attempt, so releases never push a hint towards `maxClaimAttempts`.
 */
export async function releaseSpineDispatch(
  db: PostgresJsDatabase,
  options: { dispatchId: string; workerId: string; notBefore?: string },
): Promise<boolean> {
  const result = await db.execute(sql`
    UPDATE opaque_dispatch
    SET delivery_state = ${SpineDeliveryState.Ready},
        lease_ref_id = NULL,
        lease_expires_at = NULL,
        attempt = greatest(attempt - 1, 0),
        not_before = ${options.notBefore === undefined ? sql`now()` : sql`${options.notBefore}::timestamptz`},
        updated_at = now()
    WHERE dispatch_id = ${options.dispatchId}
      AND delivery_state = ${SpineDeliveryState.Leased}
      AND lease_ref_id = ${options.workerId}
  `);
  return getRowsAffected(result) > 0;
}

/**
 * Makes the hint for one revision of an execution due now, for `ctx.flows.wake`: a `ready` or
 * `retry-scheduled` hint whose `not_before` is still ahead gets `not_before = now()`, so the next
 * claim takes it. Never touches a `leased`, `acknowledged` or `dead_lettered` hint and never
 * moves a time later. Returns whether a hint moved.
 */
export async function advanceSpineDispatchNotBefore(
  db: PostgresJsDatabase,
  options: { executionId: string; tenantRouteId: string; expectedRevision: number },
): Promise<boolean> {
  const result = await db.execute(sql`
    UPDATE opaque_dispatch
    SET not_before = now(),
        updated_at = now()
    WHERE execution_id = ${options.executionId}
      AND tenant_route_id = ${options.tenantRouteId}
      AND expected_revision = ${options.expectedRevision}
      AND delivery_state IN (${SpineDeliveryState.Ready}, ${SpineDeliveryState.RetryScheduled})
      AND not_before > now()
  `);
  return getRowsAffected(result) > 0;
}

/**
 * The tenant route the spine last dispatched an execution for, whatever the hint's state.
 * A request-side engine that never claimed the execution uses this to find the plane its row
 * lives on before it reads, cancels or resumes it. Undefined when the spine holds no hint.
 */
export async function findSpineDispatchTenantRoute(
  db: PostgresJsDatabase,
  executionId: string,
): Promise<string | undefined> {
  const result = await db.execute(sql`
    SELECT tenant_route_id
    FROM opaque_dispatch
    WHERE execution_id = ${executionId}
    ORDER BY created_at DESC
    LIMIT 1
  `);
  const row = asRows(result)[0];
  return row?.tenant_route_id == null ? undefined : String(row.tenant_route_id);
}

export async function ackSpineDispatch(
  db: PostgresJsDatabase,
  dispatchId: string,
  workerId?: string,
): Promise<boolean> {
  const result = await db.execute(sql`
    UPDATE opaque_dispatch
    SET delivery_state = ${SpineDeliveryState.Acknowledged},
        lease_ref_id = NULL,
        lease_expires_at = NULL,
        updated_at = now()
    WHERE dispatch_id = ${dispatchId}
      AND delivery_state <> ${SpineDeliveryState.Acknowledged}
      ${workerId === undefined ? sql`` : sql`AND lease_ref_id = ${workerId}`}
  `);
  return getRowsAffected(result) > 0;
}

/**
 * Parks a hint no claim can act on — its tenant route cannot be resolved claim after claim —
 * so it stops being re-leased on every poll. Left for an operator; never claimed again.
 */
export async function deadLetterSpineDispatch(
  db: PostgresJsDatabase,
  dispatchId: string,
  failureCategoryId: string,
): Promise<boolean> {
  const result = await db.execute(sql`
    UPDATE opaque_dispatch
    SET delivery_state = ${SpineDeliveryState.DeadLettered},
        lease_ref_id = NULL,
        lease_expires_at = NULL,
        privacy_safe_failure_category_id = ${failureCategoryId},
        updated_at = now()
    WHERE dispatch_id = ${dispatchId}
      AND delivery_state <> ${SpineDeliveryState.Acknowledged}
      AND delivery_state <> ${SpineDeliveryState.DeadLettered}
  `);
  return getRowsAffected(result) > 0;
}

/**
 * Publish a hint, or refresh the one already published for the same (tenant route, execution,
 * revision). The refresh never touches a hint a worker holds (`leased`) or one that is
 * finished (`acknowledged`, `dead_lettered`): a publisher that read its outbox row before
 * the owner published it — another process's `dispatch_outbox` pump — would otherwise reset
 * a live lease to `ready` and hand the step to a second worker. Only a tenant-epoch bump
 * (which fences the old holder anyway) may replace a leased hint. When the existing hint is
 * kept, it is returned as it stands.
 */
export async function upsertSpineDispatch(
  db: PostgresJsDatabase,
  record: OpaqueDispatchRecord,
): Promise<OpaqueDispatchRecord> {
  const result = await db.execute(sql`
    INSERT INTO opaque_dispatch (
      dispatch_id, contract_version, tenant_route_id, execution_id,
      definition_id, definition_version, step_id, tenant_execution_state_ref_id,
      expected_revision, tenant_epoch, work_class_id, priority_class_id,
      delivery_state, attempt, not_before, lease_ref_id, lease_expires_at,
      privacy_safe_failure_category_id, correlation_id, created_at, updated_at
    ) VALUES (
      ${record.dispatchId}, ${record.contractVersion}, ${record.tenantRouteId},
      ${record.executionId}, ${record.definitionId}, ${record.definitionVersion},
      ${record.stepId}, ${record.tenantExecutionStateRefId},
      ${record.expectedRevision}, ${record.tenantEpoch}, ${record.workClassId},
      ${record.priorityClassId}, ${record.deliveryState}, ${record.attempt},
      ${record.notBefore}::timestamptz, ${record.leaseRefId ?? null},
      ${record.leaseExpiresAt ?? null}, ${record.privacySafeFailureCategoryId ?? null},
      ${record.correlationId}, ${record.createdAt}::timestamptz, ${record.updatedAt}::timestamptz
    )
    ON CONFLICT (tenant_route_id, execution_id, expected_revision)
    DO UPDATE SET
      delivery_state = EXCLUDED.delivery_state,
      step_id = EXCLUDED.step_id,
      tenant_epoch = EXCLUDED.tenant_epoch,
      not_before = EXCLUDED.not_before,
      updated_at = EXCLUDED.updated_at,
      lease_ref_id = EXCLUDED.lease_ref_id,
      lease_expires_at = EXCLUDED.lease_expires_at
    WHERE opaque_dispatch.delivery_state NOT IN (
        ${SpineDeliveryState.Acknowledged}, ${SpineDeliveryState.DeadLettered}
      )
      AND (
        opaque_dispatch.delivery_state <> ${SpineDeliveryState.Leased}
        OR EXCLUDED.tenant_epoch > opaque_dispatch.tenant_epoch
      )
    RETURNING *
  `);
  const row = asRows(result)[0];
  if (row) return spineRowFromSql(row);
  // The guard kept the existing hint: report it.
  const existing = asRows(
    await db.execute(sql`
      SELECT * FROM opaque_dispatch
      WHERE tenant_route_id = ${record.tenantRouteId}
        AND execution_id = ${record.executionId}
        AND expected_revision = ${record.expectedRevision}
    `),
  )[0];
  if (!existing) throw new Error('spine upsert returned no row');
  return spineRowFromSql(existing);
}
