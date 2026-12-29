// ── HTTP Response Compression ──
// Zero-dependency Fastify onSend compression using Node's built-in `node:zlib`.
// Uses async libuv threadpool compression (Brotli quality 4 / Gzip level 6) so
// large JSON responses compress without blocking the Node.js event loop.

import { brotliCompress, gzip, constants as zlibConstants } from 'node:zlib';
import type { FastifyInstance, FastifyReply } from 'fastify';

/** Supported HTTP Content-Encoding values. */
export const CompressionEncoding = {
  Br: 'br',
  Gzip: 'gzip',
} as const;

export type CompressionEncoding = (typeof CompressionEncoding)[keyof typeof CompressionEncoding];

export interface CompressionOptions {
  /** Enable or disable HTTP response compression (default: `true`). */
  enabled?: boolean;
  /** Minimum uncompressed byte length required before compressing (default: `1024`). */
  threshold?: number;
  /**
   * Allowed encodings in server preference order when client weights tie
   * (default: `['br', 'gzip']`).
   */
  encodings?: readonly CompressionEncoding[];
  /** Brotli quality level 0–11 (default: `4` for fast real-time JSON compression). */
  brotliQuality?: number;
  /** Gzip compression level 0–9 (default: `6`). */
  gzipLevel?: number;
}

interface ResolvedCompressionOptions {
  enabled: boolean;
  threshold: number;
  encodings: readonly CompressionEncoding[];
  brotliQuality: number;
  gzipLevel: number;
}

const DEFAULT_THRESHOLD = 1024;
const DEFAULT_ENCODINGS: readonly CompressionEncoding[] = ['br', 'gzip'];
const DEFAULT_BROTLI_QUALITY = 4;
const DEFAULT_GZIP_LEVEL = 6;

const COMPRESSIBLE_EXACT_TYPES = new Set([
  'application/json',
  'application/javascript',
  'application/ecmascript',
  'application/xml',
  'application/yaml',
  'application/x-yaml',
  'application/x-www-form-urlencoded',
]);

const QVALUE_PATTERN = /^(?:0(?:\.\d+)?|1(?:\.0+)?|\.\d+)$/;

function clampInteger(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

/** Normalize user-supplied compression option into resolved defaults. */
export function resolveCompressionOptions(
  options?: boolean | CompressionOptions,
): ResolvedCompressionOptions {
  if (options === false) {
    return {
      enabled: false,
      threshold: DEFAULT_THRESHOLD,
      encodings: [],
      brotliQuality: DEFAULT_BROTLI_QUALITY,
      gzipLevel: DEFAULT_GZIP_LEVEL,
    };
  }

  const opts: CompressionOptions = options === true || options === undefined ? {} : options;
  if (opts.enabled === false) {
    return {
      enabled: false,
      threshold: DEFAULT_THRESHOLD,
      encodings: [],
      brotliQuality: DEFAULT_BROTLI_QUALITY,
      gzipLevel: DEFAULT_GZIP_LEVEL,
    };
  }

  const rawEncodings = opts.encodings ?? DEFAULT_ENCODINGS;
  const encodings: CompressionEncoding[] = [];
  for (const enc of rawEncodings) {
    if ((enc === 'br' || enc === 'gzip') && !encodings.includes(enc)) {
      encodings.push(enc);
    }
  }

  const threshold =
    typeof opts.threshold === 'number' && Number.isFinite(opts.threshold)
      ? Math.max(0, Math.trunc(opts.threshold))
      : DEFAULT_THRESHOLD;

  return {
    enabled: encodings.length > 0,
    threshold,
    encodings,
    brotliQuality: clampInteger(opts.brotliQuality ?? DEFAULT_BROTLI_QUALITY, 0, 11),
    gzipLevel: clampInteger(opts.gzipLevel ?? DEFAULT_GZIP_LEVEL, 0, 9),
  };
}

/**
 * Negotiate the best Content-Encoding for a request's `Accept-Encoding` header
 * according to RFC 9110 §12.5.3 (respecting `q=0` rejections, wildcards `*`,
 * quality weights, and server preference order on ties).
 */
export function negotiateEncoding(
  acceptEncoding: string | string[] | undefined,
  supported: readonly CompressionEncoding[] = DEFAULT_ENCODINGS,
): CompressionEncoding | null {
  if (supported.length === 0 || acceptEncoding === undefined) {
    return null;
  }

  const header = Array.isArray(acceptEncoding) ? acceptEncoding.join(', ') : acceptEncoding;
  if (header.trim().length === 0) {
    return null;
  }

  const explicit = new Map<string, number>();
  let wildcardQ: number | undefined;

  for (const rawPart of header.split(',')) {
    const part = rawPart.trim();
    if (!part) continue;

    const segments = part.split(';');
    const coding = segments[0]?.trim().toLowerCase();
    if (!coding) continue;

    let q = 1;
    let invalidQ = false;

    for (let i = 1; i < segments.length; i++) {
      const param = segments[i]?.trim();
      if (!param) continue;
      const eqIdx = param.indexOf('=');
      if (eqIdx === -1) continue;

      const key = param.slice(0, eqIdx).trim().toLowerCase();
      if (key === 'q') {
        const rawVal = param.slice(eqIdx + 1).trim();
        if (!QVALUE_PATTERN.test(rawVal)) {
          invalidQ = true;
          break;
        }
        const parsed = Number.parseFloat(rawVal);
        if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
          invalidQ = true;
          break;
        }
        q = parsed;
      }
    }

    if (invalidQ) continue;

    if (coding === '*') {
      wildcardQ = wildcardQ === undefined ? q : Math.max(wildcardQ, q);
    } else {
      const prev = explicit.get(coding);
      explicit.set(coding, prev === undefined ? q : Math.max(prev, q));
    }
  }

  let bestEncoding: CompressionEncoding | null = null;
  let bestWeight = 0;

  for (const enc of supported) {
    let weight: number;
    if (explicit.has(enc)) {
      weight = explicit.get(enc) ?? 0;
    } else if (enc === 'gzip' && explicit.has('x-gzip')) {
      weight = explicit.get('x-gzip') ?? 0;
    } else if (wildcardQ !== undefined) {
      weight = wildcardQ;
    } else {
      weight = 0;
    }

    if (weight > bestWeight) {
      bestWeight = weight;
      bestEncoding = enc;
    }
  }

  return bestEncoding;
}

/**
 * Determine whether a response `Content-Type` is safe and beneficial to compress.
 * Explicitly excludes `text/event-stream` (SSE) and binary formats.
 */
export function isCompressibleContentType(
  contentType: string | number | string[] | undefined,
): boolean {
  const raw = Array.isArray(contentType) ? contentType[0] : contentType;
  if (typeof raw !== 'string') {
    return false;
  }

  const semiIdx = raw.indexOf(';');
  const mediaType = (semiIdx === -1 ? raw : raw.slice(0, semiIdx)).trim().toLowerCase();
  if (mediaType.length === 0) {
    return false;
  }

  // Never compress Server-Sent Events (must stream unbuffered)
  if (mediaType === 'text/event-stream') {
    return false;
  }

  if (mediaType.startsWith('text/')) {
    return true;
  }

  if (COMPRESSIBLE_EXACT_TYPES.has(mediaType)) {
    return true;
  }

  if (mediaType.endsWith('+json') || mediaType.endsWith('+xml')) {
    return true;
  }

  return false;
}

/** Check whether a `Cache-Control` header contains the `no-transform` directive. */
export function hasNoTransformCacheControl(
  cacheControl: string | number | string[] | undefined,
): boolean {
  if (cacheControl === undefined) {
    return false;
  }
  const raw = Array.isArray(cacheControl) ? cacheControl.join(',') : String(cacheControl);
  if (!raw.toLowerCase().includes('no-transform')) {
    return false;
  }
  for (const directive of raw.split(',')) {
    if (directive.trim().toLowerCase() === 'no-transform') {
      return true;
    }
  }
  return false;
}

/**
 * Append `Accept-Encoding` to an existing `Vary` header value without duplicating
 * tokens and while preserving `Vary: *`.
 */
export function appendVaryAcceptEncoding(existing: string | number | string[] | undefined): string {
  if (existing === undefined) {
    return 'Accept-Encoding';
  }

  const rawEntries = Array.isArray(existing) ? existing : [String(existing)];
  const tokens: string[] = [];
  let hasAcceptEncoding = false;

  for (const entry of rawEntries) {
    for (const part of entry.split(',')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      if (trimmed === '*') {
        return '*';
      }
      if (trimmed.toLowerCase() === 'accept-encoding') {
        hasAcceptEncoding = true;
      }
      tokens.push(trimmed);
    }
  }

  if (!hasAcceptEncoding) {
    tokens.push('Accept-Encoding');
  }

  return tokens.join(', ');
}

/** Weaken a strong ETag (`"abc"` -> `W/"abc"`) per RFC 9110 §8.8.3 when compressing. */
export function weakenEtag(etag: string | number | string[] | undefined): string | undefined {
  if (typeof etag !== 'string') {
    return undefined;
  }
  const trimmed = etag.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  if (trimmed.startsWith('W/')) {
    return trimmed;
  }
  return `W/${trimmed}`;
}

/**
 * Register zero-dependency async HTTP response compression on a Fastify instance.
 *
 * Compresses buffered (`string` / `Buffer` / `Uint8Array`) compressible responses
 * at or above `threshold` bytes when the client advertises a supported `Accept-Encoding`.
 * Streaming payloads, SSE (`text/event-stream`), binary media types, `HEAD` requests,
 * `1xx`/`204`/`304` responses, already-encoded responses, and `Cache-Control: no-transform`
 * responses are passed through untouched.
 */
export function registerCompression(
  app: FastifyInstance,
  options?: boolean | CompressionOptions,
): void {
  const resolved = resolveCompressionOptions(options);
  if (!resolved.enabled) {
    return;
  }

  const { threshold, encodings, brotliQuality, gzipLevel } = resolved;
  const inFlightReplies = new WeakSet<FastifyReply>();

  app.addHook('onSend', (request, reply, payload, done) => {
    // Guard against async route handlers that called `reply.send(body)` without
    // returning `reply`: Fastify's wrapThenable invokes a duplicate `reply.send(undefined)`
    // before async zlib finishes. Dropping that duplicate prevents clobbering the real body.
    if (payload === undefined && inFlightReplies.has(reply)) {
      return;
    }

    // 1. Skip HEAD requests and status codes that do not carry compressible bodies
    if (
      request.method === 'HEAD' ||
      reply.statusCode < 200 ||
      reply.statusCode === 204 ||
      reply.statusCode === 304
    ) {
      done(null, payload);
      return;
    }

    // 2. Only compress buffered string / Buffer / Uint8Array payloads (never buffer streams)
    if (
      payload === null ||
      payload === undefined ||
      (typeof payload !== 'string' && !Buffer.isBuffer(payload) && !(payload instanceof Uint8Array))
    ) {
      done(null, payload);
      return;
    }

    // 3. Skip if response already specifies a Content-Encoding
    const existingEncoding = reply.getHeader('content-encoding');
    if (existingEncoding !== undefined && String(existingEncoding).trim().length > 0) {
      done(null, payload);
      return;
    }

    // 4. Respect Cache-Control: no-transform
    if (hasNoTransformCacheControl(reply.getHeader('cache-control'))) {
      done(null, payload);
      return;
    }

    // 5. Only compress explicitly allowlisted text/JSON/XML/JS types (never SSE or binaries)
    if (!isCompressibleContentType(reply.getHeader('content-type'))) {
      done(null, payload);
      return;
    }

    // 6. Fast-path threshold check
    let originalByteLength: number;
    if (typeof payload === 'string') {
      if (payload.length === 0 || payload.length * 3 < threshold) {
        done(null, payload);
        return;
      }
      originalByteLength = Buffer.byteLength(payload, 'utf8');
    } else {
      originalByteLength = payload.byteLength;
    }

    if (originalByteLength === 0 || originalByteLength < threshold) {
      done(null, payload);
      return;
    }

    // 7. Response is eligible for encoding negotiation — mark Vary: Accept-Encoding
    reply.header('vary', appendVaryAcceptEncoding(reply.getHeader('vary')));

    // 8. Negotiate encoding from request Accept-Encoding (omitted -> no compression)
    const encoding = negotiateEncoding(request.headers['accept-encoding'], encodings);
    if (!encoding) {
      done(null, payload);
      return;
    }

    // 9. Avoid spending CPU if client already disconnected
    if (reply.raw?.destroyed) {
      done(null, payload);
      return;
    }

    // 10. Compress asynchronously on libuv threadpool (never block the event loop)
    inFlightReplies.add(reply);

    const onCompressed = (err: Error | null, compressed: Buffer) => {
      inFlightReplies.delete(reply);

      // 11. Fall back to original payload on error or when output is not strictly smaller
      if (err || !compressed || compressed.byteLength >= originalByteLength) {
        done(null, payload);
        return;
      }

      // 12. Update response headers (Content-Encoding, Content-Length, weak ETag)
      reply.header('content-encoding', encoding);
      if (reply.getHeader('transfer-encoding') !== undefined) {
        reply.removeHeader('content-length');
      } else {
        reply.header('content-length', compressed.byteLength);
      }

      const weakened = weakenEtag(reply.getHeader('etag'));
      if (weakened !== undefined) {
        reply.header('etag', weakened);
      }

      done(null, compressed);
    };

    if (encoding === 'br') {
      brotliCompress(
        payload,
        {
          params: {
            [zlibConstants.BROTLI_PARAM_QUALITY]: brotliQuality,
            [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
            [zlibConstants.BROTLI_PARAM_SIZE_HINT]: originalByteLength,
          },
        },
        onCompressed,
      );
    } else {
      gzip(payload, { level: gzipLevel }, onCompressed);
    }
  });
}
