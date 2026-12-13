// ── API Module ──
// HTTP route generation: registers Fastify routes for capabilities.
// Maps a capability to its HTTP method: the declared `api.method` where there is one,
// otherwise the kind's default (query→GET, action/job→POST).
//
// Key exports: registerAllRoutes, registerCapabilityRoute, isApiExposed, streamedBody
// (a capability answering with bytes: `output: streamedBodyOutput`)

export { capabilityHttpMethod, isApiExposed } from './exposure.js';
export {
  authenticationFailureToHttp,
  buildAuthenticationRequest,
} from './authentication-http.js';
export { parseCookieHeader } from './cookies.js';
export type { RequestIdOptions, RouteRequestIds } from './request-id.js';
export {
  isWellFormedRequestId,
  REQUEST_ID_HEADER,
  requestIdOf,
  requestIdsFor,
  resolveRequestId,
  withRequestId,
} from './request-id.js';
export {
  contentDisposition,
  isStreamedBody,
  isStreamedBodySchema,
  sendStreamedBody,
  STREAMED_BODY_BRAND,
  StreamedBodyLengthError,
  streamedBody,
  streamedBodyOutput,
} from './streamed-body.js';
export type { StreamedBody, StreamedBodyOptions, StreamedBodySource } from './streamed-body.js';
export {
  isStreamedUpload,
  STREAMED_UPLOAD_BRAND,
  streamedUpload,
  streamedUploadFieldOf,
  streamedUploadInput,
  UPLOAD_INPUT_HEADER,
  uploadRequestFields,
} from './streamed-upload.js';
export type { StreamedUpload, StreamedUploadOptions } from './streamed-upload.js';
export {
  LOCALE_COOKIE_NAME,
  registerAllRoutes,
  registerCapabilityRoute,
  registerStreamingRoute,
  resolveRequestLocale,
} from './route-generator.js';
export type {
  DependencyOptions,
  ResolveRequestLocaleOptions,
  RouteGeneratorConfig,
  StreamingRouteOptions,
} from './route-generator.js';
export {
  buildIdempotencyStoreKey,
  createInMemoryIdempotencyStore,
  DEFAULT_IN_MEMORY_IDEMPOTENCY_MAX_ENTRIES,
  DEFAULT_IN_MEMORY_IDEMPOTENCY_TTL_MS,
  hashPayload,
  IdempotencyAbortedError,
  isAnonymousIdempotencyPrincipal,
  MAX_PAYLOAD_DEPTH,
  parseIdempotencyTtl,
  PayloadTooDeepError,
  principalsMatch,
} from './idempotency.js';
export {
  createDatabaseIdempotencyStore,
  IdempotencyClaimLostError,
  REQUEST_IDEMPOTENCY_TABLE,
  requestIdempotencyDdl,
  sweepExpiredIdempotencyRecords,
} from './database-idempotency-store.js';
export type {
  DatabaseIdempotencyStoreOptions,
  IdempotencyDatabaseRequest,
  IdempotencyDatabaseTarget,
  IdempotencySweepOptions,
} from './database-idempotency-store.js';
export { createRequestIdempotencyTable } from './idempotency-schema.js';
export { executeIdempotently } from './idempotent-execution.js';
export type {
  ExecuteIdempotentlyParams,
  IdempotentExecutionOutcome,
} from './idempotent-execution.js';
export type {
  IdempotencyClaimResult,
  IdempotencyPrincipal,
  IdempotencyRecord,
  IdempotencyStore,
  IdempotencyStoreOptions,
  InMemoryIdempotencyStoreOptions,
} from './idempotency.js';
