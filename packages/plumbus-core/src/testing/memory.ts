// ── Tier 2 Memory & GC Test Helpers ──
// Deterministic garbage-collection and heap-growth assertions for `**/*.memory.test.ts`.
// Run via `pnpm test:memory` (Node `--expose-gc`, `--maxWorkers=1`).

export interface GarbageCollectedOptions {
  /** Human-readable label for failure diagnostics. */
  label?: string;
  /** Size of the attached Buffer sentinel in bytes (default: 1 MiB). */
  sentinelBytes?: number;
  /** Maximum GC + macrotask rounds to wait for collection (default: 10). */
  maxGcRounds?: number;
}

export interface BoundedHeapGrowthOptions {
  /** Human-readable label for failure diagnostics. */
  label?: string;
  /** Warmup iterations executed before taking the baseline heap measurement. */
  warmup?: number;
  /** Measured soak iterations. */
  iterations: number;
  /** Maximum tolerated retained heap growth per iteration (bytes). */
  maxBytesPerIteration: number;
  /** Optional absolute cap on total retained heap growth (bytes). */
  maxTotalBytes?: number;
  /** Workload to execute on each iteration. */
  fn: (iteration: number) => void | Promise<void>;
}

export interface HeapGrowthMeasurement {
  baselineBytes: number;
  afterBytes: number;
  retainedBytes: number;
  bytesPerIteration: number;
}

type GlobalWithGc = typeof globalThis & { gc?: () => void };

function requireGc(): () => void {
  const gc = (globalThis as GlobalWithGc).gc;
  if (typeof gc !== 'function') {
    throw new Error(
      'Tier 2 memory assertions require Node --expose-gc. Run via `pnpm test:memory` or with NODE_OPTIONS="--expose-gc".',
    );
  }
  return gc;
}

function nextMacrotask(delayMs = 10): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, delayMs);
    timer.unref?.();
  });
}

/**
 * Trigger multiple full V8 GC cycles separated by macrotask ticks so both
 * weak references and `FinalizationRegistry` callbacks settle reliably.
 */
export async function forceGc(rounds = 4): Promise<void> {
  const gc = requireGc();
  const count = Math.max(1, Math.floor(rounds));
  for (let i = 0; i < count; i += 1) {
    await nextMacrotask(10);
    gc();
  }
  await nextMacrotask(10);
}

/**
 * Verify that an object graph created and torn down by `runLifecycle` does not
 * retain references to the supplied sentinel after teardown.
 */
export async function assertGarbageCollected(
  runLifecycle: (sentinel: { readonly payload: Buffer }) => void | Promise<void>,
  options: GarbageCollectedOptions = {},
): Promise<void> {
  const gc = requireGc();
  const label = options.label ?? 'sentinel';
  const sentinelBytes = options.sentinelBytes ?? 1024 * 1024;
  const maxGcRounds = Math.max(1, Math.floor(options.maxGcRounds ?? 10));

  let finalized = false;
  const registry = new FinalizationRegistry<string>(() => {
    finalized = true;
  });

  // Allocate and drop the strong reference inside an inner scope so no local
  // stack slot in `assertGarbageCollected` can keep the sentinel alive.
  const weakRef = await (async () => {
    const sentinel = { payload: Buffer.alloc(sentinelBytes, 0xab) };
    const ref = new WeakRef(sentinel);
    registry.register(sentinel, label);
    await runLifecycle(sentinel);
    return ref;
  })();

  for (let round = 0; round < maxGcRounds; round += 1) {
    await nextMacrotask(15);
    gc();
    if (weakRef.deref() === undefined && finalized) {
      return;
    }
  }

  // One final check: WeakRef cleared proves V8 reclaimed the object even if
  // the FinalizationRegistry microtask/callback was deferred.
  await nextMacrotask(20);
  gc();
  if (weakRef.deref() === undefined) {
    return;
  }

  throw new Error(
    `Memory leak detected: "${label}" sentinel (${sentinelBytes} bytes) was still reachable after ${maxGcRounds} GC cycles.`,
  );
}

/**
 * Execute a warmup phase, collect garbage, run `iterations` cycles of `fn`,
 * collect garbage again, and assert that retained `heapUsed` growth stays
 * within `maxBytesPerIteration` (and optional `maxTotalBytes`).
 */
export async function assertBoundedHeapGrowth(
  options: BoundedHeapGrowthOptions,
): Promise<HeapGrowthMeasurement> {
  requireGc();
  const label = options.label ?? 'heap soak';
  const iterations = Math.max(1, Math.floor(options.iterations));
  const warmup =
    options.warmup !== undefined
      ? Math.max(0, Math.floor(options.warmup))
      : Math.min(25, Math.max(5, Math.floor(iterations / 10)));

  for (let i = 0; i < warmup; i += 1) {
    await options.fn(i);
  }
  await forceGc(4);
  const baselineBytes = process.memoryUsage().heapUsed;

  for (let i = 0; i < iterations; i += 1) {
    await options.fn(warmup + i);
  }
  await forceGc(4);
  const afterBytes = process.memoryUsage().heapUsed;

  const retainedBytes = Math.max(0, afterBytes - baselineBytes);
  const bytesPerIteration = retainedBytes / iterations;

  if (bytesPerIteration > options.maxBytesPerIteration) {
    throw new Error(
      `Bounded heap growth exceeded for "${label}": retained ${retainedBytes} bytes over ${iterations} iterations ` +
        `(${bytesPerIteration.toFixed(1)} B/iter > limit ${options.maxBytesPerIteration} B/iter; ` +
        `baseline=${baselineBytes}, after=${afterBytes}).`,
    );
  }
  if (options.maxTotalBytes !== undefined && retainedBytes > options.maxTotalBytes) {
    throw new Error(
      `Total retained heap growth exceeded for "${label}": retained ${retainedBytes} bytes ` +
        `(> limit ${options.maxTotalBytes} bytes; baseline=${baselineBytes}, after=${afterBytes}).`,
    );
  }

  return { baselineBytes, afterBytes, retainedBytes, bytesPerIteration };
}
