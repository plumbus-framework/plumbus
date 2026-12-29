/**
 * Run an async operation over `items` with a fixed upper bound on concurrent
 * in-flight invocations. Avoids N+1 sequential RTT waterfalls without flooding
 * a database connection pool.
 */
export async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  const workerCount = Math.max(1, Math.min(limit, items.length));
  let nextIndex = 0;
  const workers = Array.from({ length: workerCount }, async () => {
    while (nextIndex < items.length) {
      const idx = nextIndex++;
      const item = items[idx];
      if (item !== undefined) {
        await fn(item);
      }
    }
  });
  await Promise.all(workers);
}
