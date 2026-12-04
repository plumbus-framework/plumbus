// ── Light testing entry ──
// `@plumbus/core/testing/light`: Vitest's own API and nothing of the framework's runtime.
//
// `@plumbus/core/testing` also carries the mock context, the capability runner, the flow
// simulator and the security and governance helpers, which import the framework (the data
// layer, Drizzle, the server). A test file that needs only `describe` / `it` / `expect` / `vi` —
// a pure function, a React component, a config check — pays for that import in every fresh
// worker: about half a second and more under load, per file, for nothing it uses. Such a file
// imports from here instead. So does a `setupFiles` module, which runs before every test file.
//
// Nothing here may import the framework's runtime: `light.test.ts` walks this module's import
// graph and fails if it reaches anything but Vitest and `data/default-read-ceiling.ts`.

export type { DefaultReadCeiling } from '../data/default-read-ceiling.js';
// The default read ceiling, for a setup file: applied when (and only if) the data layer is loaded.
export { setDefaultReadCeiling } from '../data/default-read-ceiling.js';
// The same names `@plumbus/core/testing` re-exports from Vitest.
export { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
