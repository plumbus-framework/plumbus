// ── Database idempotency store ──
// `Idempotency-Key` records in a framework table on the database the request's capability
// writes to: the spine (`request_idempotency`) for control-plane requests, the tenant's data
// plane (`<framework schema>.request_idempotency`) for tenant requests. Shared by every
// process, so a retry that lands on another copy replays instead of running again.
//
// Claim: a short committed insert (`in-progress`, a lease). Completion: written inside the
// capability's business transaction when it has one, so the business effect and the stored
// answer commit together or not at all. A retry while the claim is live gets 409 with
// Retry-After; once the lease lapses with no completion, the business transaction did not
// commit and the request runs again.

import { createHash, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { AuthContext } from '../types/security.js';
import { FRAMEWORK_SCHEMA } from '../data/schema-generator.js';
import { qualifyTable } from '../durable/apply-ddl.js';
import { IdempotencyClaimLostError, PlumbusError } from '../errors/index.js';
import { ErrorCode } from '../types/enums.js';
import type {
  IdempotencyClaimResult,
  IdempotencyPrincipal,
  IdempotencyStore,
  IdempotencyStoreOptions,
} from './idempotency.js';

import { REQUEST_IDEMPOTENCY_TABLE } from './idempotency-schema.js';

export { REQUEST_IDEMPOTENCY_TABLE };

const DEFAULT_LEASE_MS = 60_000;
/** Kept this long when the route declares no `ttl`. */
const DEFAULT_TTL_MS = 86_400_000;
const SWEEP_INTERVAL_MS = 3_600_000;
/** When a sweep stopped at its cap with expired rows left, the next one may start this soon. */
const SWEEP_BACKLOG_INTERVAL_MS = 60_000;
const DEFAULT_SWEEP_BATCH_SIZE = 1000;
const DEFAULT_SWEEP_MAX_BATCHES = 50;
const DEFAULT_SWEEP_MAX_DURATION_MS = 5_000;

/** What `resolveDatabase` is told about one request's key. */
export interface IdempotencyDatabaseRequest {
  /** Whose key it is (`userId`, `tenantId`). */
  principal: IdempotencyPrincipal;
  /** The caller's auth context, when the route passes it (the core `/api` routes do). */
  auth?: AuthContext;
  /**
   * The request's database: where the capability's own transaction runs. Absent when the
   * caller has none to give (a nested `ctx.capabilities.invoke` with a key): the resolver then
   * picks the database, or the claim is refused (`idempotency-database-missing`).
   */
  database?: PostgresJsDatabase;
  /** Whether `database` is the control plane or a tenant plane. */
  plane: 'spine' | 'tenant';
}

/** Where `resolveDatabase` puts one request's key. */
export interface IdempotencyDatabaseTarget {
  database: PostgresJsDatabase;
  /** Selects the schema (`tenantSchema` / `spineSchema`) unless `schema` names one. */
  plane: 'spine' | 'tenant';
  /** Schema of `request_idempotency` on `database`. Default: the plane's schema. */
  schema?: string;
  /**
   * Called once when the store is done with the request's key (its completion or release
   * was written, or the claim was refused): give back what the resolution holds, such as a
   * data-plane lease.
   */
  release?: () => void;
}

export interface DatabaseIdempotencyStoreOptions {
  /**
   * Where a request's key is kept. Default: the request's database (`options.database`, the
   * database the route runs the capability's transaction on). A host whose request
   * repositories live on the control plane while tenant work runs on per-tenant databases
   * returns the tenant's plane here, so stored responses — tenant-private content included —
   * stay on that tenant's database instead of the control plane. Return `undefined` for the
   * default. A throw refuses the request.
   *
   * Called once per request that presents a key, before the claim; the target (and its
   * `release`) is held until the store has written the completion or the release. When the
   * target is not the request's database the completion cannot join the capability's
   * transaction: it is written right after the capability returns (`complete`), and a crash
   * between the capability's commit and that write lets a retry run the capability again once
   * the claim's lease lapses — the window a capability without a transaction always has.
   */
  resolveDatabase?: (
    request: IdempotencyDatabaseRequest,
  ) => IdempotencyDatabaseTarget | undefined | Promise<IdempotencyDatabaseTarget | undefined>;
  /**
   * How long a claim holds the key before a retry may run the request again (default 60 s).
   * Active executions extend the lease automatically via `heartbeatIntervalMs` so long-running
   * capabilities keep ownership until they finish, while a crashed process stops renewing and
   * its claim lapses after `leaseMs`.
   */
  leaseMs?: number;
  /**
   * How often active executions renew an `in-progress` claim's lease in milliseconds
   * (default: `Math.max(100, Math.floor(leaseMs / 3))`). Set `false` to disable automatic
   * lease renewal.
   */
  heartbeatIntervalMs?: number | false;
  /** Retention when the route declares no `api.idempotency.ttl` (default 24 h). */
  defaultTtlMs?: number;
  /** Schema of the table on tenant data planes. Default the framework schema (`core_plumbus`). */
  tenantSchema?: string;
  /** Schema of the table on the spine. Default unqualified (`search_path`, normally `public`). */
  spineSchema?: string;
  /** Receives sweep failures (default: silent). */
  onSweepError?: (error: unknown) => void;
  /**
   * How often the store sweeps expired records on each database it has seen (default one
   * hour). The sweep starts beside a claim and is never awaited by the request. A sweep that
   * stopped at its cap with expired rows left lets the next one start after a minute.
   */
  sweepIntervalMs?: number;
  /** Bounds of one sweep (defaults: 1000 rows per statement, 50 statements, 5 s). */
  sweep?: Pick<IdempotencySweepOptions, 'batchSize' | 'maxBatches' | 'maxDurationMs'>;
}

export interface IdempotencySweepOptions {
  /** Schema of the table (`undefined` → unqualified, the spine). */
  schemaName?: string;
  /** Rows deleted per statement (default 1000). */
  batchSize?: number;
  /** Statements per sweep (default 50). */
  maxBatches?: number;
  /** Stop starting new statements after this long (default 5000 ms). */
  maxDurationMs?: number;
  /**
   * The former single-statement form: at most `limit` rows, one statement. Used only when
   * neither `batchSize` nor `maxBatches` is given.
   */
  limit?: number;
}

interface IdempotencySweepResult {
  deleted: number;
  /** False when the sweep stopped at `maxBatches` or `maxDurationMs` with expired rows left. */
  drained: boolean;
}

export { IdempotencyClaimLostError };

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function asRows(result: unknown): Record<string, unknown>[] {
  return Array.isArray(result) ? (result as Record<string, unknown>[]) : [];
}

/** `CREATE TABLE IF NOT EXISTS` for one plane; `schemaName` undefined → unqualified (spine). */
export function requestIdempotencyDdl(schemaName?: string): string {
  const table = qualifyTable(schemaName, REQUEST_IDEMPOTENCY_TABLE);
  const index = `${REQUEST_IDEMPOTENCY_TABLE}_expires_idx`;
  return [
    `CREATE TABLE IF NOT EXISTS ${table} (
      key_hash text PRIMARY KEY,
      principal_id text NOT NULL,
      tenant_scope text NOT NULL,
      payload_hash text NOT NULL,
      state text NOT NULL,
      claim_token uuid,
      lease_expires_at timestamptz,
      response jsonb,
      created_at timestamptz NOT NULL DEFAULT now(),
      completed_at timestamptz,
      expires_at timestamptz NOT NULL
    );`,
    `CREATE INDEX IF NOT EXISTS ${index} ON ${table} (expires_at);`,
  ].join('\n');
}

/**
 * Delete expired records (completed past their TTL, abandoned claims past theirs) on one plane,
 * in batches of `batchSize` through the `expires_at` index until none is left, or until
 * `maxBatches` statements or `maxDurationMs` have been spent. The store runs it on each
 * database at most once per `sweepIntervalMs`; a host may also schedule it. A record a claim
 * renews while the sweep runs is never deleted (each statement re-checks the expiry and skips
 * locked rows). Returns how many rows were deleted.
 */
export async function sweepExpiredIdempotencyRecords(
  db: PostgresJsDatabase,
  options: IdempotencySweepOptions = {},
): Promise<number> {
  return (await sweepIdempotencyBatches(db, options)).deleted;
}

async function sweepIdempotencyBatches(
  db: PostgresJsDatabase,
  options: IdempotencySweepOptions,
): Promise<IdempotencySweepResult> {
  const table = qualifyTable(options.schemaName, REQUEST_IDEMPOTENCY_TABLE);
  const legacySingle =
    options.limit !== undefined &&
    options.batchSize === undefined &&
    options.maxBatches === undefined;
  const batchSize = Math.max(1, options.batchSize ?? options.limit ?? DEFAULT_SWEEP_BATCH_SIZE);
  const maxBatches = legacySingle
    ? 1
    : Math.max(1, options.maxBatches ?? DEFAULT_SWEEP_MAX_BATCHES);
  const deadline = Date.now() + (options.maxDurationMs ?? DEFAULT_SWEEP_MAX_DURATION_MS);
  let deleted = 0;
  for (let batch = 0; batch < maxBatches; batch += 1) {
    const rows = asRows(
      await db.execute(sql`
        DELETE FROM ${sql.raw(table)}
        WHERE key_hash IN (
          SELECT key_hash FROM ${sql.raw(table)}
          WHERE expires_at < now()
          ORDER BY expires_at
          LIMIT ${batchSize}
          FOR UPDATE SKIP LOCKED
        )
          AND expires_at < now()
        RETURNING key_hash
      `),
    );
    deleted += rows.length;
    if (rows.length < batchSize) return { deleted, drained: true };
    if (Date.now() >= deadline) break;
  }
  return { deleted, drained: false };
}

/**
 * The database-backed `IdempotencyStore`. Pass it as `createServer({ idempotencyStore })` or
 * export it from `app/server.ts` (`export const idempotencyStore`); `@plumbus/api` routes use
 * the server's store unless given their own. The table must exist on every plane a request
 * can write to: `requestIdempotencyDdl()` / `migrations/spine` on the spine,
 * `requestIdempotencyDdl('core_plumbus')` / `migrations/durable-tenant` on tenant planes.
 */
export function createDatabaseIdempotencyStore(
  options: DatabaseIdempotencyStoreOptions = {},
): IdempotencyStore {
  const leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
  const heartbeatIntervalMs =
    options.heartbeatIntervalMs === false
      ? undefined
      : (options.heartbeatIntervalMs ?? Math.max(100, Math.floor(leaseMs / 3)));
  const defaultTtlMs = options.defaultTtlMs ?? DEFAULT_TTL_MS;
  const tenantSchema = options.tenantSchema ?? FRAMEWORK_SCHEMA;
  const sweepIntervalMs = options.sweepIntervalMs ?? SWEEP_INTERVAL_MS;
  /** When the next sweep may start on each database. */
  const nextSweepAt = new WeakMap<object, number>();

  interface Target {
    database: PostgresJsDatabase;
    table: string;
    schemaName: string | undefined;
    keyHash?: string;
    release?: () => void;
  }

  /** Targets resolved at claim time, by claim token, until the completion or release. */
  const held = new Map<string, Target>();

  function requestDatabase(storeOptions: IdempotencyStoreOptions | undefined): PostgresJsDatabase {
    const database = storeOptions?.database;
    if (!database) {
      throw new PlumbusError(
        ErrorCode.Internal,
        'The database idempotency store needs the request database (options.database)',
        { reason: 'idempotency-database-missing' },
      );
    }
    return database;
  }

  function targetOf(
    database: PostgresJsDatabase,
    plane: 'spine' | 'tenant' | undefined,
    schema?: string,
    release?: () => void,
  ): Target {
    const schemaName = schema ?? (plane === 'tenant' ? tenantSchema : options.spineSchema);
    return {
      database,
      table: qualifyTable(schemaName, REQUEST_IDEMPOTENCY_TABLE),
      schemaName,
      ...(release ? { release } : {}),
    };
  }

  /** The default target: the request's database. */
  function target(storeOptions: IdempotencyStoreOptions | undefined): Target {
    const token = storeOptions?.claimToken;
    const claimed = token ? held.get(token) : undefined;
    if (claimed) return claimed;
    return targetOf(requestDatabase(storeOptions), storeOptions?.plane);
  }

  /** Ask the host where this request's key goes (default: the request's database). */
  async function resolveTarget(
    principal: IdempotencyPrincipal,
    storeOptions: IdempotencyStoreOptions | undefined,
  ): Promise<Target> {
    if (!options.resolveDatabase)
      return targetOf(requestDatabase(storeOptions), storeOptions?.plane);
    const database = storeOptions?.database;
    const plane = storeOptions?.plane ?? 'spine';
    const resolved = await options.resolveDatabase({
      principal,
      ...(storeOptions?.auth ? { auth: storeOptions.auth } : {}),
      ...(database ? { database } : {}),
      plane,
    });
    if (!resolved) return targetOf(requestDatabase(storeOptions), storeOptions?.plane);
    return targetOf(resolved.database, resolved.plane, resolved.schema, resolved.release);
  }

  /** The store is done with this request's key: give back what its resolution holds. */
  function settle(storeOptions: IdempotencyStoreOptions | undefined): void {
    const token = storeOptions?.claimToken;
    if (!token) return;
    const claimed = held.get(token);
    held.delete(token);
    claimed?.release?.();
  }

  /** Start a sweep beside the request when one is due; the request never waits for it. */
  function sweepWhenDue(database: PostgresJsDatabase, schemaName: string | undefined): void {
    if (Date.now() < (nextSweepAt.get(database) ?? 0)) return;
    // Held off until this sweep ends, so one database never runs two sweeps at once.
    nextSweepAt.set(database, Number.POSITIVE_INFINITY);
    void sweepIdempotencyBatches(database, { ...options.sweep, schemaName }).then(
      (result) =>
        nextSweepAt.set(
          database,
          Date.now() +
            (result.drained
              ? sweepIntervalMs
              : Math.min(sweepIntervalMs, SWEEP_BACKLOG_INTERVAL_MS)),
        ),
      (error) => {
        nextSweepAt.set(database, Date.now() + sweepIntervalMs);
        options.onSweepError?.(error);
      },
    );
  }

  /** `ttl: 'never'` keeps the record for good; the column takes no NULL. */
  const expiryOf = (ttlMs: number) =>
    Number.isFinite(ttlMs)
      ? sql`now() + ${`${ttlMs} milliseconds`}::interval`
      : sql`'infinity'::timestamptz`;
  const ttlOf = (storeOptions?: IdempotencyStoreOptions) => storeOptions?.ttlMs ?? defaultTtlMs;

  /** Mark this request's claim completed; false when the claim is no longer this request's. */
  async function finish(
    executor: PostgresJsDatabase,
    key: string,
    result: unknown,
    storeOptions: IdempotencyStoreOptions | undefined,
  ): Promise<boolean> {
    const token = storeOptions?.claimToken;
    if (!token) return false;
    const resolvedTarget = target(storeOptions);
    const keyHash = resolvedTarget.keyHash ?? sha256(key);
    const response = JSON.stringify({ v: result === undefined ? null : result });
    const rows = asRows(
      await executor.execute(sql`
        UPDATE ${sql.raw(resolvedTarget.table)}
        SET state = 'completed',
            response = ${response}::jsonb,
            completed_at = now(),
            lease_expires_at = NULL,
            expires_at = ${expiryOf(ttlOf(storeOptions))}
        WHERE key_hash = ${keyHash}
          AND state = 'in-progress'
          AND claim_token = ${token}::uuid
        RETURNING key_hash
      `),
    );
    return rows.length > 0;
  }

  async function claim(
    key: string,
    payloadHash: string,
    principal: IdempotencyPrincipal,
    storeOptions: IdempotencyStoreOptions | undefined,
  ): Promise<IdempotencyClaimResult> {
    const resolved = await resolveTarget(principal, storeOptions);
    let result: IdempotencyClaimResult;
    try {
      result = await claimOn(resolved, key, payloadHash, principal, ttlOf(storeOptions));
    } catch (error) {
      resolved.release?.();
      throw error;
    }
    if (result.status === 'new' && result.token) held.set(result.token, resolved);
    else resolved.release?.();
    return result;
  }

  async function claimOn(
    resolved: Target,
    key: string,
    payloadHash: string,
    principal: IdempotencyPrincipal,
    ttlMs: number,
  ): Promise<IdempotencyClaimResult> {
    const { database, table, schemaName } = resolved;
    sweepWhenDue(database, schemaName);
    const keyHash = sha256(key);
    resolved.keyHash = keyHash;
    const payloadDigest = sha256(payloadHash);
    const token = randomUUID();
    const lease = `${leaseMs} milliseconds`;
    const expiry = expiryOf(Math.max(ttlMs, leaseMs));
    // Single CTE roundtrip: attempt to claim a new/expired/abandoned key, and only when the
    // claim did not take ownership, return the existing row in the same statement.
    const rows = asRows(
      await database.execute(sql`
          WITH claimed AS (
            INSERT INTO ${sql.raw(table)} AS existing (
              key_hash, principal_id, tenant_scope, payload_hash, state, claim_token,
              lease_expires_at, expires_at
            ) VALUES (
              ${keyHash}, ${principal.userId ?? ''}, ${principal.tenantId ?? 'spine'},
              ${payloadDigest}, 'in-progress', ${token}::uuid,
              now() + ${lease}::interval, ${expiry}
            )
            ON CONFLICT (key_hash) DO UPDATE SET
              principal_id = EXCLUDED.principal_id,
              tenant_scope = EXCLUDED.tenant_scope,
              payload_hash = EXCLUDED.payload_hash,
              state = 'in-progress',
              claim_token = EXCLUDED.claim_token,
              lease_expires_at = EXCLUDED.lease_expires_at,
              response = NULL,
              completed_at = NULL,
              created_at = now(),
              expires_at = EXCLUDED.expires_at
            WHERE existing.expires_at < now()
               OR (
                 existing.state = 'in-progress'
                 AND existing.lease_expires_at < now()
                 AND existing.payload_hash = EXCLUDED.payload_hash
               )
            RETURNING claim_token::text AS claim_token
          )
          SELECT
            true AS claimed_by_me,
            claim_token,
            NULL::text AS principal_id,
            NULL::text AS tenant_scope,
            NULL::text AS payload_hash,
            NULL::text AS state,
            NULL::jsonb AS response,
            NULL::int AS retry_after
          FROM claimed
          UNION ALL
          SELECT
            false AS claimed_by_me,
            NULL::text AS claim_token,
            principal_id,
            tenant_scope,
            payload_hash,
            state,
            response,
            greatest(0, ceil(extract(epoch FROM lease_expires_at - now())))::int AS retry_after
          FROM ${sql.raw(table)}
          WHERE key_hash = ${keyHash}
            AND NOT EXISTS (SELECT 1 FROM claimed)
        `),
    );
    const current = rows[0];
    if (!current) {
      // Swept or raced concurrently between conflict check and snapshot read: claim again.
      return claimOn(resolved, key, payloadHash, principal, ttlMs);
    }
    if (current.claimed_by_me === true && current.claim_token === token) {
      return { status: 'new', token };
    }
    if (
      current.principal_id !== (principal.userId ?? '') ||
      current.tenant_scope !== (principal.tenantId ?? 'spine')
    ) {
      return { status: 'conflict', reason: 'principal' };
    }
    if (current.payload_hash !== payloadDigest) {
      return { status: 'conflict', reason: 'payload' };
    }
    if (current.state === 'completed') {
      const stored = current.response as { v?: unknown } | null;
      return {
        status: 'replay',
        record: { payloadHash, result: stored?.v ?? null, principal },
      } satisfies IdempotencyClaimResult;
    }
    return {
      status: 'in-progress',
      retryAfterSeconds: Math.max(1, Number(current.retry_after ?? 1)),
    };
  }

  return {
    kind: 'database',
    ...(heartbeatIntervalMs !== undefined ? { heartbeatIntervalMs } : {}),
    claim,

    async renewLease(key, storeOptions) {
      const token = storeOptions?.claimToken;
      if (!token) return false;
      const resolvedTarget = target(storeOptions);
      const keyHash = resolvedTarget.keyHash ?? sha256(key);
      const lease = `${leaseMs} milliseconds`;
      const rows = asRows(
        await resolvedTarget.database.execute(sql`
          UPDATE ${sql.raw(resolvedTarget.table)}
          SET lease_expires_at = now() + ${lease}::interval,
              expires_at = GREATEST(expires_at, now() + ${lease}::interval)
          WHERE key_hash = ${keyHash}
            AND state = 'in-progress'
            AND claim_token = ${token}::uuid
          RETURNING key_hash
        `),
      );
      return rows.length > 0;
    },

    async completeInTransaction(tx, key, result, storeOptions) {
      // A key kept on another database than the capability's transaction cannot commit with
      // it: say so, and the caller writes the completion once the capability has returned.
      if (target(storeOptions).database !== storeOptions?.database) return false;
      if (!(await finish(tx, key, result, storeOptions))) {
        throw new IdempotencyClaimLostError({ reason: 'idempotency-claim-lost' });
      }
      return true;
    },

    async complete(key, result, storeOptions) {
      // Written and committed by `completeInTransaction`; `release` gives back the claim.
      if (storeOptions?.completedInTransaction === true) return;
      // Outside a business transaction (the capability has none, or the key is kept on another
      // database): written after the fact. A crash before this statement leaves the claim to
      // lapse, and a retry runs again.
      await finish(target(storeOptions).database, key, result, storeOptions);
    },

    async abort(key, storeOptions) {
      const token = storeOptions?.claimToken;
      if (!token) return;
      const resolvedTarget = target(storeOptions);
      const keyHash = resolvedTarget.keyHash ?? sha256(key);
      // The request failed: release the key at once so the caller may retry.
      await resolvedTarget.database.execute(sql`
        DELETE FROM ${sql.raw(resolvedTarget.table)}
        WHERE key_hash = ${keyHash}
          AND state = 'in-progress'
          AND claim_token = ${token}::uuid
      `);
    },

    release(_key, storeOptions) {
      settle(storeOptions);
    },
  };
}
