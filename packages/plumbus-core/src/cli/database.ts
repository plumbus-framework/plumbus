import { loadAppConfig } from '../config/index.js';
import { connectPostgresDatabase } from '../data/index.js';

/** Run permits a missing connection. Seed and migration commands report it to the caller. */
export async function connectDb(dbOverride?: string) {
  try {
    const { database } = await loadAppConfig({});
    const { db, sql } = await connectPostgresDatabase(
      dbOverride === undefined ? database : { ...database, database: dbOverride },
    );
    return sql ? { db, sql, close: () => sql.end() } : null;
  } catch {
    return null;
  }
}
