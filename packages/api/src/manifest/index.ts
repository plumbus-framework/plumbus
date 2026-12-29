// ── API manifest parsing, validation, and exposure resolution ──

export { buildDefaultManifest } from './default-manifest.js';
export { parseManifest } from './parse.js';
export { indexManifestEntries, resolveExposure } from './resolve.js';
export { ApiManifestSchema, ApiMethodSchema, SecuritySchemeSchema } from './schema.js';
export type { ApiManifest, ApiManifestEntry, ApiManifestFinding, SecurityScheme } from './types.js';
export { indexCapabilities, validateManifest } from './validate-against-registry.js';
export { validateSecurityConfig } from './validate-security.js';
