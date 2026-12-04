// ── The process's default read ceiling, set without loading the framework ──
// `defaultReadCeilingPolicy()` (read-ceiling.ts) is the policy of every repository built without
// one: direct `createRepository` calls, an `EntityRegistry` the host never configured. A host or
// a test setup that wants that default to follow its own settings says so here.
//
// This module imports nothing, on purpose: `@plumbus/core/testing/light` re-exports
// `setDefaultReadCeiling`, so a test file that never touches a repository does not load the
// data layer (Drizzle, zod, the error classes) to say what the ceiling would be. The setting is
// kept on `globalThis` under a registered symbol, so it reaches the data layer whether that is
// loaded before or after the call, and when a process holds two copies of this module.

/** What `setDefaultReadCeiling` takes. A field left out means the framework's own default. */
export interface DefaultReadCeiling {
  /** Rows one read may return without `{ unbounded: true }` (a whole number ≥ 1). Default 1000. */
  maxRows?: number;
  /** `warn` (default): report an over-ceiling read. `error`: refuse it. */
  mode?: 'warn' | 'error';
}

interface DefaultReadCeilingSlot {
  setting: DefaultReadCeiling;
  /** Set by the data layer once the shared default policy exists: applies a later setting to it. */
  apply?: (setting: DefaultReadCeiling) => void;
}

const SLOT = Symbol.for('@plumbus/core/default-read-ceiling');

function slot(): DefaultReadCeilingSlot {
  const holder = globalThis as { [SLOT]?: DefaultReadCeilingSlot };
  holder[SLOT] ??= { setting: {} };
  return holder[SLOT];
}

/**
 * Sets the read ceiling of every repository that was given none (the process-wide default
 * policy). Takes effect at once for repositories that already exist, and for every one built
 * later. `{}` puts the framework's defaults back (1000 rows, `warn`).
 *
 * Not for `ctx.data`: the server and the worker configure that from `data.readCeiling` /
 * `data.readCeilingMode` (`PLUMBUS_READ_CEILING`, `PLUMBUS_READ_CEILING_MODE`).
 */
export function setDefaultReadCeiling(setting: DefaultReadCeiling = {}): void {
  const { maxRows, mode } = setting;
  if (maxRows !== undefined && (!Number.isInteger(maxRows) || maxRows < 1)) {
    throw new RangeError('The read ceiling must be a whole number of at least 1');
  }
  if (mode !== undefined && mode !== 'warn' && mode !== 'error') {
    throw new RangeError("The read ceiling mode must be 'warn' or 'error'");
  }
  const held = slot();
  held.setting = {
    ...(maxRows === undefined ? {} : { maxRows }),
    ...(mode === undefined ? {} : { mode }),
  };
  held.apply?.(held.setting);
}

/** What `setDefaultReadCeiling` was last given (`{}` when it never was). */
export function configuredDefaultReadCeiling(): DefaultReadCeiling {
  return { ...slot().setting };
}

/** The data layer's side: called once, when the shared default policy is first made. */
export function bindDefaultReadCeiling(apply: (setting: DefaultReadCeiling) => void): void {
  slot().apply = apply;
}
