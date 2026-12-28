import type { StrictDiscoveryDirectory } from '../cli/discover.js';

/**
 * Set to `true` to stop `plumbus start`, `dev` and `worker` when an `app/` module or
 * `app/server.ts` cannot load.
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
