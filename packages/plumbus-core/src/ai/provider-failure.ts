// ── Provider failures that cost nothing ──
// Decides whether a failed provider attempt can have been billed. The AI service records an
// attempt that never reached the provider, or that the provider turned away, as zero spend;
// every other failure is charged a conservative estimate so dollar budgets stay enforced.

/** Node syscalls that fail before a request byte is written: name resolution and TCP connect. */
const PRE_REQUEST_SYSCALLS = new Set([
  'getaddrinfo',
  'getnameinfo',
  'connect',
  'queryA',
  'queryAaaa',
]);

/** Codes raised while resolving the host, opening the connection or negotiating TLS. */
const PRE_REQUEST_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EAI_FAIL',
  'EAI_NONAME',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'EADDRNOTAVAIL',
  // Node's fetch (undici): the connection did not open within its connect timeout.
  'UND_ERR_CONNECT_TIMEOUT',
  // TLS handshake failures: the HTTP request is only written once the handshake completes.
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'ERR_TLS_HANDSHAKE_TIMEOUT',
  'ERR_SSL_WRONG_VERSION_NUMBER',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'CERT_REVOKED',
  'CERT_UNTRUSTED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'HOSTNAME_MISMATCH',
]);

/**
 * Thrown by the built-in adapters before any provider I/O: local request validation, and a call
 * cancelled while it waited at a rate-limit cooldown with nothing sent.
 */
const PRE_REQUEST_ERROR_NAMES = new Set([
  'AIInvalidRequestError',
  'ProviderRequestNotSentError',
  // A spending limit refused the call before it was sent.
  'AIBudgetExceededError',
]);

/**
 * 4xx answers that can follow work the model already did, so they are not free: a model that
 * ran past its timeout (408, Bedrock's `ModelTimeoutException`) and a model that failed while
 * processing or streaming (424, Bedrock's `ModelErrorException` / `ModelStreamErrorException`).
 */
const POSSIBLY_BILLED_CLIENT_STATUSES = new Set([408, 424]);

// `fetch failed` wraps the socket error in `cause`; a short walk is enough for every adapter.
const MAX_CAUSE_DEPTH = 5;

function readProperty(value: object, key: string): unknown {
  return (value as Record<string, unknown>)[key];
}

/**
 * HTTP status of an error response, from the shapes adapters throw: `statusCode`
 * (`ProviderAPIError`), `status` (vendor SDK API errors) and `$metadata.httpStatusCode`
 * (AWS SDK exceptions).
 */
function httpStatus(error: object): number | undefined {
  const metadata = readProperty(error, '$metadata');
  const candidates = [
    readProperty(error, 'statusCode'),
    readProperty(error, 'status'),
    typeof metadata === 'object' && metadata !== null
      ? readProperty(metadata, 'httpStatusCode')
      : undefined,
  ];
  return candidates.find((value): value is number => typeof value === 'number');
}

function isPreRequestError(error: object): boolean {
  const code = readProperty(error, 'code');
  if (typeof code === 'string' && PRE_REQUEST_CODES.has(code)) return true;
  const syscall = readProperty(error, 'syscall');
  if (typeof syscall === 'string' && PRE_REQUEST_SYSCALLS.has(syscall)) return true;
  const name = readProperty(error, 'name');
  if (typeof name === 'string' && PRE_REQUEST_ERROR_NAMES.has(name)) return true;
  // A 4xx is the provider declining the request (auth, rate limit, invalid or oversized
  // input): no completion ran. A 3xx is a redirect the adapter refused to follow (it would have
  // carried the credential elsewhere), so no completion ran either. A 5xx stays unknown — the
  // work may have run before it failed.
  const status = httpStatus(error);
  return (
    status !== undefined &&
    status >= 300 &&
    status < 500 &&
    !POSSIBLY_BILLED_CLIENT_STATUSES.has(status)
  );
}

/**
 * Errors that end a call after one of its earlier attempts may have been billed (a 408/5xx
 * answer). Whatever the final failure looks like, a cooldown, a 4xx or a refused connection,
 * the call as a whole is not free. Kept beside the error, not on it, so callers see the error
 * exactly as raised.
 */
const possiblyBilledFailures = new WeakSet<object>();

/** Records that `error` ends a call an earlier attempt of which may have been billed. */
export function markPossiblyBilledFailure<T>(error: T): T {
  if (typeof error === 'object' && error !== null) possiblyBilledFailures.add(error);
  return error;
}

/**
 * True when a failed provider attempt cannot have been billed: the host did not resolve, the
 * connection or TLS handshake never completed, the adapter rejected the request locally, or
 * the provider declined it with a 4xx, or answered with a redirect that was not followed (3xx).
 * Anything else (a dropped connection, a read timeout, a
 * 5xx, a 408/424 model timeout or model error, an unrecognised error) may have been billed and
 * is not cost-free, and so is any failure that ends a call after a possibly billed attempt.
 */
export function isCostFreeProviderFailure(error: unknown): boolean {
  if (typeof error === 'object' && error !== null && possiblyBilledFailures.has(error))
    return false;
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth += 1) {
    if (typeof current !== 'object' || current === null) return false;
    if (isPreRequestError(current)) return true;
    // Happy-eyeballs connects report one failure per address in an AggregateError.
    const errors = readProperty(current, 'errors');
    if (
      Array.isArray(errors) &&
      errors.length > 0 &&
      errors.every((inner) => isCostFreeProviderFailure(inner))
    ) {
      return true;
    }
    current = readProperty(current, 'cause');
  }
  return false;
}
