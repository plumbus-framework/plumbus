import type { StrictDiscoveryDirectory } from '../cli/discover.js';

/**
 * `plumbus start`, `dev`, `worker` and `mcp serve` stop when an `app/` module cannot load. Set
 * to `false` to skip such modules instead, with one line each on stderr.
 */
export const STRICT_DISCOVERY_ENV = 'PLUMBUS_STRICT_DISCOVERY';

/** Every directory `strict` accepts. */
export const STRICT_DISCOVERY_DIRECTORIES: readonly StrictDiscoveryDirectory[] = Object.freeze([
  'capabilities',
  'entities',
  'flows',
  'events',
  'prompts',
  'translations',
  'schemas',
]);

export function strictDiscoveryEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return env[STRICT_DISCOVERY_ENV]?.trim().toLowerCase() !== 'false';
}
