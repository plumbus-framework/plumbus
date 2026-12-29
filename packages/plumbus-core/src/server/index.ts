// ── Server Module ──
// Fastify server bootstrap: wires up auth, routes, error handling, and middleware.
//
// Key exports: createServer, registerCompression

export { createServer } from './bootstrap.js';
export type { PlumbusServer, ServerConfig } from './bootstrap.js';
export type { AuthComponentHealth, HttpAuthenticationRuntime } from './authentication-runtime.js';
export {
  CompressionEncoding,
  appendVaryAcceptEncoding,
  hasNoTransformCacheControl,
  isCompressibleContentType,
  negotiateEncoding,
  registerCompression,
  resolveCompressionOptions,
  weakenEtag,
} from './compression.js';
export type { CompressionOptions } from './compression.js';

export { createFastify } from './fastify.js';
