import { and, asc, eq, inArray, lt, sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { AIBudgetExceededError, DataValidationError } from '../../errors/index.js';
import { compareDecimals, requireDecimal, sumDecimals } from '../../fields/exact-decimal.js';
import { aiSpendReservationTable, aiSpendTable, USD } from './entities.js';
import type {
  AISpendCall,
  AISpendLimit,
  AISpendLimiter,
  AISpendPrice,
  AISpendReservationRow,
} from './types.js';

export interface PostgresSpendLimiterOptions {
  /** Every limit must have room for a call. At least one. */
  limits: readonly AISpendLimit[];
  /** Prices for models outside the built-in catalog. A call without a price is refused. */
  price?: (call: AISpendCall) => AISpendPrice | undefined;
  /**
   * Output cap sent with calls that set no `maxTokens`. Without it those calls are refused,
   * because they have no maximum cost.
   */
  defaultMaxOutputTokens?: number;
  /**
   * Allow providers that do not report their retries (`reportsRetries`), holding this many
   * attempts while a call runs. An attempt such a provider repeated behind the scenes is not
   * counted once the call succeeds, so a limit can then be exceeded. By default they are
   * refused. The built-in, Bedrock and Plumbus decision providers all report.
   */
  unreportedAttempts?: number;
  /**
   * Most input tokens one image is held at until the real usage is known. Default 50 000, more
   * than the known models charge for the largest image they accept.
   */
  maxImageInputTokens?: number;
  /**
   * After this long a reservation that was never dispatched is given back: its worker died
   * before sending. Default 5 minutes.
   */
  undispatchedTimeoutMs?: number;
}

const spend = aiSpendTable;
const reservations = aiSpendReservationTable;
type Tx = Parameters<Parameters<PostgresJsDatabase['transaction']>[0]>[0];

/** Times are compared with the database's clock, so they are written by it too. */
const DATABASE_NOW = sql`now()`;

const optionsSchema = z.object({
  limits: z
    .array(
      z.object({
        name: z.string().min(1),
        usd: z.union([z.number().finite().nonnegative(), z.string()]),
        window: z.enum(['day', 'month', 'total']),
        timezone: z.string().min(1).optional(),
        scope: z.union([z.enum(['all', 'tenant', 'actor', 'run']), z.function()]).optional(),
      }),
    )
    .min(1),
  defaultMaxOutputTokens: z.number().int().positive().optional(),
  unreportedAttempts: z.number().int().positive().optional(),
  maxImageInputTokens: z.number().int().positive().optional(),
  undispatchedTimeoutMs: z.number().positive().optional(),
});

/** USD as stored. A number is rounded up to the tenth decimal, so a limit is never exceeded. */
function toUsd(amount: number | string, what: string): string {
  if (typeof amount === 'string') {
    const text = requireDecimal(amount, USD, { entity: 'AISpendLimiter', field: what });
    if (!text.startsWith('-')) return text;
  } else if (Number.isFinite(amount) && amount >= 0 && amount < 1e9) {
    const whole = Math.floor(amount);
    // Only the fraction is scaled, so large amounts keep their digits.
    const units = Math.ceil((amount - whole) * 1e10 - 1e-4);
    const total = BigInt(whole) * 10n ** 10n + BigInt(Math.max(units, 0));
    const digits = total.toString().padStart(11, '0');
    return `${digits.slice(0, -10)}.${digits.slice(-10)}`;
  }
  throw new DataValidationError(`AI spend: ${what} must be a nonnegative USD amount`, { what });
}

function minus(a: string, ...rest: string[]): string {
  const negated = rest.map((value) => (value.startsWith('-') ? value.slice(1) : `-${value}`));
  return sumDecimals([a, ...negated], USD.scale);
}

function scopeValue(limit: AISpendLimit, call: Partial<AISpendCall>): string | undefined {
  switch (limit.scope ?? 'all') {
    case 'all':
      return '';
    case 'tenant':
      return call.tenantId;
    case 'actor':
      return call.actor;
    case 'run':
      return call.runId;
    default:
      return (limit.scope as (call: AISpendCall) => string | undefined)(call as AISpendCall);
  }
}

interface AppliedLimit {
  key: string;
  name: string;
  scope: string;
  usd: string;
}

/**
 * Hard AI spending limits kept in PostgreSQL, shared by every process and surviving restarts.
 * Add `aiSpendEntities` to the app's entities and migrate first, then pass the limiter as
 * `createServer({ aiSpendLimiter })` or export it from `app/server.ts`.
 *
 * Each step is one short transaction; nothing is locked while a provider is called. Rows are
 * always locked in key order, so concurrent calls cannot deadlock.
 */
export function createPostgresSpendLimiter(
  db: PostgresJsDatabase,
  options: PostgresSpendLimiterOptions,
): AISpendLimiter {
  const parsed = optionsSchema.safeParse(options);
  if (!parsed.success) {
    throw new DataValidationError('Invalid AI spending limits', { issues: parsed.error.issues });
  }
  const limits = options.limits.map((limit) => {
    const timezone = limit.timezone ?? 'UTC';
    try {
      new Intl.DateTimeFormat('en', { timeZone: timezone });
    } catch {
      throw new DataValidationError('Invalid AI spending limit time zone', { timezone });
    }
    return { ...limit, timezone, usd: toUsd(limit.usd, 'usd') };
  });
  if (new Set(limits.map((limit) => limit.name)).size !== limits.length) {
    throw new DataValidationError('AI spending limits need unique names', {
      names: limits.map((limit) => limit.name),
    });
  }
  const undispatchedTimeoutMs = options.undispatchedTimeoutMs ?? 5 * 60_000;

  /** The limits that apply to `call` now, by the database clock, in locking order. */
  async function appliedLimits(tx: Tx, call: Partial<AISpendCall>): Promise<AppliedLimit[]> {
    const today = new Map<string, string>();
    const applied: AppliedLimit[] = [];
    for (const limit of limits) {
      const scope = scopeValue(limit, call);
      if (scope === undefined) continue;
      let date = today.get(limit.timezone);
      if (date === undefined && limit.window !== 'total') {
        const rows = (await tx.execute(
          sql`SELECT to_char(now() AT TIME ZONE ${limit.timezone}, 'YYYY-MM-DD') AS date`,
        )) as unknown as Array<{ date: string }>;
        date = rows[0]?.date ?? '';
        today.set(limit.timezone, date);
      }
      const period =
        limit.window === 'total' ? '' : limit.window === 'day' ? date : date?.slice(0, 7);
      applied.push({
        key: JSON.stringify([limit.name, scope, limit.window, period]),
        name: limit.name,
        scope,
        usd: limit.usd,
      });
    }
    return applied.sort((a, b) => (a.key < b.key ? -1 : 1));
  }

  /** Lock the rows of `keys` in key order. */
  function lockRows(tx: Tx, keys: string[]) {
    return tx
      .select({ key: spend.limitKey, spent: spend.spentUsd, reserved: spend.reservedUsd })
      .from(spend)
      .where(inArray(spend.limitKey, keys))
      .orderBy(asc(spend.limitKey))
      .for('update') as unknown as Promise<Array<{ key: string; spent: string; reserved: string }>>;
  }

  async function ensureRows(tx: Tx, applied: AppliedLimit[]): Promise<void> {
    await tx
      .insert(spend)
      .values(applied.map((limit) => ({ limitKey: limit.key, limitName: limit.name })))
      .onConflictDoNothing({ target: spend.limitKey });
  }

  async function tryReserve(call: AISpendCall, maxUsd: string): Promise<string> {
    return db.transaction(async (tx) => {
      const applied = await appliedLimits(tx, call);
      const keys = applied.map((limit) => limit.key);
      if (applied.length > 0) {
        await ensureRows(tx, applied);
        const rows = new Map((await lockRows(tx, keys)).map((row) => [row.key, row]));
        for (const limit of applied) {
          const row = rows.get(limit.key);
          const available = minus(limit.usd, row?.spent ?? '0', row?.reserved ?? '0');
          if (compareDecimals(maxUsd, available) > 0) {
            // Throwing rolls everything back: a refusal changes no limit.
            throw new AIBudgetExceededError(
              `limit "${limit.name}" of $${limit.usd} has $${available} left, and this call can cost up to $${maxUsd}`,
              { limit: limit.name, limitUsd: limit.usd, availableUsd: available, maxUsd },
            );
          }
        }
        await tx
          .update(spend)
          .set({
            reservedUsd: sql`${spend.reservedUsd} + ${maxUsd}::numeric`,
            updatedAt: DATABASE_NOW,
          })
          .where(inArray(spend.limitKey, keys));
      }
      const inserted = (await tx
        .insert(reservations)
        .values({
          status: 'reserved',
          limitKeys: keys,
          maxUsd,
          provider: call.provider,
          model: call.model,
          operation: call.operation,
          ownerTenantId: call.tenantId ?? null,
          actor: call.actor ?? null,
          runId: call.runId ?? null,
        })
        .returning({ id: reservations.id })) as Array<{ id: string }>;
      return inserted[0]?.id as string;
    });
  }

  /** Reserved long ago, by the clock that wrote `created_at`. */
  const abandoned = sql`${reservations.createdAt} < now() - ${`${undispatchedTimeoutMs} milliseconds`}::interval`;

  /** End a reservation once, moving `actualUsd` from held to spent. */
  async function finish(
    id: string,
    status: 'settled' | 'released',
    actualUsd: string,
    onlyAbandoned = false,
  ): Promise<boolean> {
    return db.transaction(async (tx) => {
      const ended = (await tx
        .update(reservations)
        .set({ status, actualUsd, settledAt: DATABASE_NOW, updatedAt: DATABASE_NOW })
        .where(
          and(
            eq(reservations.id, id),
            inArray(reservations.status, onlyAbandoned ? ['reserved'] : ['reserved', 'dispatched']),
            onlyAbandoned ? abandoned : undefined,
          ),
        )
        .returning({ keys: reservations.limitKeys, max: reservations.maxUsd })) as Array<{
        keys: string[];
        max: string;
      }>;
      const row = ended[0];
      if (!row) return false;
      if (row.keys.length > 0) {
        await lockRows(tx, row.keys);
        await tx
          .update(spend)
          .set({
            reservedUsd: sql`${spend.reservedUsd} - ${row.max}::numeric`,
            spentUsd: sql`${spend.spentUsd} + ${actualUsd}::numeric`,
            updatedAt: DATABASE_NOW,
          })
          .where(inArray(spend.limitKey, row.keys));
      }
      return true;
    });
  }

  /** Give back what workers reserved and never sent. `dispatch` refuses those afterwards. */
  async function releaseAbandoned(): Promise<number> {
    const rows = (await db
      .select({ id: reservations.id })
      .from(reservations)
      .where(and(eq(reservations.status, 'reserved'), abandoned))
      .limit(100)) as Array<{ id: string }>;
    let released = 0;
    for (const { id } of rows) {
      if (await finish(id, 'released', toUsd(0, 'actualUsd'), true)) released += 1;
    }
    return released;
  }

  return {
    ...(options.price ? { priceOf: options.price } : {}),
    ...(options.defaultMaxOutputTokens !== undefined
      ? { defaultMaxOutputTokens: options.defaultMaxOutputTokens }
      : {}),
    ...(options.unreportedAttempts !== undefined
      ? { unreportedAttempts: options.unreportedAttempts }
      : {}),
    ...(options.maxImageInputTokens !== undefined
      ? { maxImageInputTokens: options.maxImageInputTokens }
      : {}),

    async reserve(call, maxUsd) {
      const amount = toUsd(maxUsd, 'maxUsd');
      try {
        return await tryReserve(call, amount);
      } catch (err) {
        if (!(err instanceof AIBudgetExceededError) || (await releaseAbandoned()) === 0) throw err;
        return tryReserve(call, amount);
      }
    },

    async dispatch(id) {
      const sent = await db
        .update(reservations)
        .set({ status: 'dispatched', dispatchedAt: DATABASE_NOW, updatedAt: DATABASE_NOW })
        .where(and(eq(reservations.id, id), eq(reservations.status, 'reserved')))
        .returning({ id: reservations.id });
      return sent.length > 0;
    },

    settle: (id, actualUsd) => finish(id, 'settled', toUsd(actualUsd, 'actualUsd')),
    release: (id) => finish(id, 'released', toUsd(0, 'actualUsd')),

    async record(call, usd) {
      const amount = toUsd(usd, 'usd');
      await db.transaction(async (tx) => {
        const applied = await appliedLimits(tx, call);
        if (applied.length === 0) return;
        const keys = applied.map((limit) => limit.key);
        await ensureRows(tx, applied);
        await lockRows(tx, keys);
        await tx
          .update(spend)
          .set({ spentUsd: sql`${spend.spentUsd} + ${amount}::numeric`, updatedAt: DATABASE_NOW })
          .where(inArray(spend.limitKey, keys));
      });
    },

    async status(call = {}) {
      return db.transaction(async (tx) => {
        const applied = await appliedLimits(tx, call);
        if (applied.length === 0) return [];
        const rows = (await tx
          .select({ key: spend.limitKey, spent: spend.spentUsd, reserved: spend.reservedUsd })
          .from(spend)
          .where(
            inArray(
              spend.limitKey,
              applied.map((limit) => limit.key),
            ),
          )) as Array<{ key: string; spent: string; reserved: string }>;
        const byKey = new Map(rows.map((row) => [row.key, row]));
        return applied.map((limit) => {
          const spentUsd = byKey.get(limit.key)?.spent ?? toUsd(0, 'usd');
          const reservedUsd = byKey.get(limit.key)?.reserved ?? toUsd(0, 'usd');
          return {
            limit: limit.name,
            ...(limit.scope !== '' ? { scope: limit.scope } : {}),
            limitUsd: limit.usd,
            spentUsd,
            reservedUsd,
            availableUsd: minus(limit.usd, spentUsd, reservedUsd),
          };
        });
      });
    },

    async listUnsettled({ olderThanMs = 0, limit = 100 } = {}) {
      const rows = await db
        .select()
        .from(reservations)
        .where(
          and(
            eq(reservations.status, 'dispatched'),
            sql`${reservations.dispatchedAt} <= now() - ${`${olderThanMs} milliseconds`}::interval`,
          ),
        )
        .orderBy(asc(reservations.dispatchedAt))
        .limit(limit);
      return rows.map(
        (row): AISpendReservationRow => ({
          id: row.id,
          status: row.status,
          maxUsd: row.maxUsd,
          provider: row.provider,
          model: row.model,
          operation: row.operation,
          ...(row.ownerTenantId ? { tenantId: row.ownerTenantId } : {}),
          ...(row.actor ? { actor: row.actor } : {}),
          ...(row.runId ? { runId: row.runId } : {}),
          createdAt: row.createdAt,
        }),
      );
    },
  };
}

/** Delete ended reservations older than `before`; the totals per limit are kept. */
export async function sweepAISpendReservations(
  db: PostgresJsDatabase,
  before: Date,
): Promise<number> {
  const deleted = await db
    .delete(reservations)
    .where(
      and(
        inArray(reservations.status, ['settled', 'released']),
        lt(reservations.settledAt, before),
      ),
    )
    .returning({ id: reservations.id });
  return deleted.length;
}
