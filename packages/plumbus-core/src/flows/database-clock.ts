import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { DataInternalError } from '../errors/index.js';

const dbDateSchema = z.coerce.date();

/** Deadline calculations and claim predicates use the same database clock. */
export async function databaseTime(db: Pick<PostgresJsDatabase, 'execute'>): Promise<Date> {
  const rows = await db.execute<{ now: Date }>(sql`SELECT clock_timestamp() AS now`);
  const raw = rows[0]?.now;
  if (raw instanceof Date && !Number.isNaN(raw.getTime())) return raw;
  const parsed = dbDateSchema.safeParse(raw);
  if (!parsed.success) throw new DataInternalError('Database clock unavailable');
  return parsed.data;
}
