/**
 * Run an async operation over `items` with a fixed upper bound on concurrent
 * in-flight invocations. Avoids N+1 sequential RTT waterfalls without flooding
 * a database connection pool.
 *
 * On the first error, stops scheduling new items, waits for all in-flight
 * workers to settle (preventing unhandled rejections or lingering background
 * mutations), and rethrows that first error.
 */
export async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  const workerCount = Math.max(1, Math.min(limit, items.length));
  let nextIndex = 0;
  let failed = false;
  let firstError: unknown;
  const workers = Array.from({ length: workerCount }, async () => {
    while (!failed && nextIndex < items.length) {
      const idx = nextIndex++;
      const item = items[idx];
      if (item !== undefined) {
        try {
          await fn(item);
        } catch (err) {
          if (!failed) {
            failed = true;
            firstError = err;
          }
          return;
        }
      }
    }
  });
  await Promise.all(workers);
  if (failed) {
    throw firstError;
  }
}
