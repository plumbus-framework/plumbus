import { randomBytes } from 'node:crypto';
import http from 'node:http';
import { Readable } from 'node:stream';
import { brotliDecompressSync, gunzipSync, gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { EntityRegistry } from '../../data/registry.js';
import { defineCapability } from '../../define/defineCapability.js';
import { ConsumerRegistry } from '../../events/consumer-registry.js';
import { EventRegistry } from '../../events/registry.js';
import { CapabilityRegistry } from '../../execution/capability-registry.js';
import { FlowRegistry } from '../../flows/registry.js';
import type { PlumbusConfig } from '../../types/config.js';
import { createServer } from '../bootstrap.js';
import {
  appendVaryAcceptEncoding,
  hasNoTransformCacheControl,
  isCompressibleContentType,
  negotiateEncoding,
  registerCompression,
  resolveCompressionOptions,
  weakenEtag,
} from '../compression.js';
import { createFastify } from '../fastify.js';

function makeLargeJsonPayload(count = 40) {
  return {
    items: Array.from({ length: count }, (_, i) => ({
      id: `item-${String(i).padStart(4, '0')}`,
      name: `Enterprise Resource Record ${i}`,
      description: 'Repeatable JSON payload for verifying HTTP response compression round-trip',
      status: i % 2 === 0 ? 'active' : 'archived',
    })),
  };
}

function makeTestConfig(): PlumbusConfig {
  return {
    environment: 'development',
    database: {
      host: 'localhost',
      port: 5432,
      database: 'plumbus_test',
      user: 'postgres',
      password: 'postgres',
      ssl: false,
      poolSize: 2,
    },
    queue: { host: 'localhost', port: 6379, prefix: 'plumbus:test' },
    auth: { provider: 'jwt', secret: 'test-secret-placeholder-32chars-min' },
  };
}

describe('HTTP Response Compression — Unit Helpers', () => {
  describe('negotiateEncoding', () => {
    it('returns null when Accept-Encoding is missing or empty', () => {
      expect(negotiateEncoding(undefined)).toBeNull();
      expect(negotiateEncoding('')).toBeNull();
      expect(negotiateEncoding('   ')).toBeNull();
    });

    it('prefers server preference (br over gzip) on equal quality weights', () => {
      expect(negotiateEncoding('gzip, deflate, br')).toBe('br');
      expect(negotiateEncoding('gzip, br')).toBe('br');
      expect(negotiateEncoding('br;q=0.8, gzip;q=0.8')).toBe('br');
      expect(negotiateEncoding('gzip, br', ['gzip', 'br'])).toBe('gzip');
    });

    it('respects explicit quality values', () => {
      expect(negotiateEncoding('gzip;q=1.0, br;q=0.5')).toBe('gzip');
      expect(negotiateEncoding('gzip;q=0.5, br;q=0.9')).toBe('br');
      expect(negotiateEncoding('br;q=0, gzip;q=1')).toBe('gzip');
      expect(negotiateEncoding('gzip;q=0, br;q=0.1')).toBe('br');
    });

    it('respects q=0 rejections and rejects when all supported encodings have q=0', () => {
      expect(negotiateEncoding('br;q=0, gzip;q=0')).toBeNull();
      expect(negotiateEncoding('*;q=0')).toBeNull();
      expect(negotiateEncoding('br;q=0, *')).toBe('gzip');
      expect(negotiateEncoding('gzip;q=0, *')).toBe('br');
      expect(negotiateEncoding('br;q=0, gzip;q=0, *;q=1')).toBeNull();
    });

    it('supports wildcard *, x-gzip alias, case-insensitivity, and array headers', () => {
      expect(negotiateEncoding('*')).toBe('br');
      expect(negotiateEncoding('x-gzip')).toBe('gzip');
      expect(negotiateEncoding('BR, GZIP')).toBe('br');
      expect(negotiateEncoding(['gzip;q=0.4', 'br;q=0.9'])).toBe('br');
    });

    it('returns null for unsupported encodings and ignores malformed q values', () => {
      expect(negotiateEncoding('deflate')).toBeNull();
      expect(negotiateEncoding('identity')).toBeNull();
      expect(negotiateEncoding('br;q=notanumber, gzip')).toBe('gzip');
      expect(negotiateEncoding('br;q=1.5, gzip;q=0.5')).toBe('gzip');
      expect(negotiateEncoding('br;q=-0.2')).toBeNull();
    });

    it('honors restricted server encodings list', () => {
      expect(negotiateEncoding('br, gzip', ['gzip'])).toBe('gzip');
      expect(negotiateEncoding('br', ['gzip'])).toBeNull();
      expect(negotiateEncoding('br, gzip', [])).toBeNull();
    });
  });

  describe('isCompressibleContentType', () => {
    it('allows JSON, text, JS, XML, SVG, and YAML media types', () => {
      expect(isCompressibleContentType('application/json')).toBe(true);
      expect(isCompressibleContentType('application/json; charset=utf-8')).toBe(true);
      expect(isCompressibleContentType('application/problem+json')).toBe(true);
      expect(isCompressibleContentType('application/vnd.api+json; charset=utf-8')).toBe(true);
      expect(isCompressibleContentType('text/plain')).toBe(true);
      expect(isCompressibleContentType('text/html; charset=utf-8')).toBe(true);
      expect(isCompressibleContentType('text/csv')).toBe(true);
      expect(isCompressibleContentType('application/javascript')).toBe(true);
      expect(isCompressibleContentType('application/xml')).toBe(true);
      expect(isCompressibleContentType('image/svg+xml')).toBe(true);
      expect(isCompressibleContentType('application/yaml')).toBe(true);
    });

    it('excludes SSE and binary/already-compressed media types', () => {
      expect(isCompressibleContentType('text/event-stream')).toBe(false);
      expect(isCompressibleContentType('text/event-stream; charset=utf-8')).toBe(false);
      expect(isCompressibleContentType('image/png')).toBe(false);
      expect(isCompressibleContentType('image/jpeg')).toBe(false);
      expect(isCompressibleContentType('video/mp4')).toBe(false);
      expect(isCompressibleContentType('audio/mpeg')).toBe(false);
      expect(isCompressibleContentType('application/octet-stream')).toBe(false);
      expect(isCompressibleContentType('application/zip')).toBe(false);
      expect(isCompressibleContentType('application/gzip')).toBe(false);
      expect(isCompressibleContentType('application/pdf')).toBe(false);
      expect(isCompressibleContentType('font/woff2')).toBe(false);
      expect(isCompressibleContentType(undefined)).toBe(false);
      expect(isCompressibleContentType('')).toBe(false);
    });
  });

  describe('hasNoTransformCacheControl', () => {
    it('detects no-transform directive accurately', () => {
      expect(hasNoTransformCacheControl('no-transform')).toBe(true);
      expect(hasNoTransformCacheControl('public, no-transform, max-age=60')).toBe(true);
      expect(hasNoTransformCacheControl('NO-TRANSFORM')).toBe(true);
      expect(hasNoTransformCacheControl(['public', 'no-transform'])).toBe(true);
      expect(hasNoTransformCacheControl('public, max-age=60')).toBe(false);
      expect(hasNoTransformCacheControl('no-cache, no-store')).toBe(false);
      expect(hasNoTransformCacheControl(undefined)).toBe(false);
    });
  });

  describe('appendVaryAcceptEncoding', () => {
    it('appends Accept-Encoding without duplicating and respects wildcard *', () => {
      expect(appendVaryAcceptEncoding(undefined)).toBe('Accept-Encoding');
      expect(appendVaryAcceptEncoding('Origin')).toBe('Origin, Accept-Encoding');
      expect(appendVaryAcceptEncoding('Origin, Accept-Encoding')).toBe('Origin, Accept-Encoding');
      expect(appendVaryAcceptEncoding('accept-encoding')).toBe('accept-encoding');
      expect(appendVaryAcceptEncoding(['Origin', 'Accept-Language'])).toBe(
        'Origin, Accept-Language, Accept-Encoding',
      );
      expect(appendVaryAcceptEncoding('*')).toBe('*');
    });
  });

  describe('weakenEtag', () => {
    it('weakens strong ETags and leaves weak ETags unchanged', () => {
      expect(weakenEtag('"abc123"')).toBe('W/"abc123"');
      expect(weakenEtag('W/"abc123"')).toBe('W/"abc123"');
      expect(weakenEtag(undefined)).toBeUndefined();
      expect(weakenEtag('')).toBeUndefined();
    });
  });

  describe('resolveCompressionOptions', () => {
    it('resolves defaults and option overrides safely', () => {
      expect(resolveCompressionOptions()).toEqual({
        enabled: true,
        threshold: 1024,
        encodings: ['br', 'gzip'],
        brotliQuality: 4,
        gzipLevel: 6,
      });
      expect(resolveCompressionOptions(false).enabled).toBe(false);
      expect(resolveCompressionOptions({ enabled: false }).enabled).toBe(false);
      expect(resolveCompressionOptions({ encodings: [] }).enabled).toBe(false);
      expect(
        resolveCompressionOptions({
          threshold: 512,
          encodings: ['gzip', 'gzip'],
          brotliQuality: 99,
          gzipLevel: -3,
        }),
      ).toEqual({
        enabled: true,
        threshold: 512,
        encodings: ['gzip'],
        brotliQuality: 11,
        gzipLevel: 0,
      });
    });
  });
});

describe('HTTP Response Compression — Fastify Integration', () => {
  it('leaves responses uncompressed when Accept-Encoding is omitted (app.inject compatibility)', async () => {
    const app = createFastify({ logger: false });
    registerCompression(app);
    const body = makeLargeJsonPayload();
    app.get('/items', async () => body);

    const res = await app.inject({ method: 'GET', url: '/items' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-encoding']).toBeUndefined();
    expect(res.headers.vary).toBe('Accept-Encoding');
    expect(res.json()).toEqual(body);

    await app.close();
  });

  it('compresses JSON >= 1024 B with brotli when Accept-Encoding includes br and gzip', async () => {
    const app = createFastify({ logger: false });
    registerCompression(app);
    const body = makeLargeJsonPayload();
    const expectedJson = JSON.stringify(body);
    app.get('/items', async () => body);

    const res = await app.inject({
      method: 'GET',
      url: '/items',
      headers: { 'accept-encoding': 'gzip, deflate, br' },
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-encoding']).toBe('br');
    expect(res.headers.vary).toBe('Accept-Encoding');
    expect(Number(res.headers['content-length'])).toBe(res.rawPayload.byteLength);
    expect(res.rawPayload.byteLength).toBeLessThan(Buffer.byteLength(expectedJson));
    expect(brotliDecompressSync(res.rawPayload).toString('utf8')).toBe(expectedJson);

    await app.close();
  });

  it('compresses JSON >= 1024 B with gzip when client requests gzip or weights gzip higher', async () => {
    const app = createFastify({ logger: false });
    registerCompression(app);
    const body = makeLargeJsonPayload();
    const expectedJson = JSON.stringify(body);
    app.get('/items', async () => body);

    const gzipOnly = await app.inject({
      method: 'GET',
      url: '/items',
      headers: { 'accept-encoding': 'gzip' },
    });
    expect(gzipOnly.headers['content-encoding']).toBe('gzip');
    expect(gunzipSync(gzipOnly.rawPayload).toString('utf8')).toBe(expectedJson);

    const weightedGzip = await app.inject({
      method: 'GET',
      url: '/items',
      headers: { 'accept-encoding': 'gzip;q=1.0, br;q=0.5' },
    });
    expect(weightedGzip.headers['content-encoding']).toBe('gzip');
    expect(gunzipSync(weightedGzip.rawPayload).toString('utf8')).toBe(expectedJson);

    const brRejected = await app.inject({
      method: 'GET',
      url: '/items',
      headers: { 'accept-encoding': 'br;q=0, gzip;q=1' },
    });
    expect(brRejected.headers['content-encoding']).toBe('gzip');
    expect(gunzipSync(brRejected.rawPayload).toString('utf8')).toBe(expectedJson);

    await app.close();
  });

  it('round-trips multi-byte UTF-8 JSON byte-for-byte', async () => {
    const app = createFastify({ logger: false });
    registerCompression(app);
    const body = {
      items: Array.from({ length: 30 }, (_, i) => ({
        id: i,
        hebrew: 'שלום עולם — בדיקת דחיסה',
        japanese: '圧縮テストデータ',
        emoji: '🚀🔥✅',
      })),
    };
    const expectedJson = JSON.stringify(body);
    app.get('/utf8', async () => body);

    const brRes = await app.inject({
      method: 'GET',
      url: '/utf8',
      headers: { 'accept-encoding': 'br' },
    });
    expect(brRes.headers['content-encoding']).toBe('br');
    expect(brotliDecompressSync(brRes.rawPayload).toString('utf8')).toBe(expectedJson);

    const gzRes = await app.inject({
      method: 'GET',
      url: '/utf8',
      headers: { 'accept-encoding': 'gzip' },
    });
    expect(gzRes.headers['content-encoding']).toBe('gzip');
    expect(gunzipSync(gzRes.rawPayload).toString('utf8')).toBe(expectedJson);

    await app.close();
  });

  it('skips payloads below threshold and respects custom threshold and encodings', async () => {
    const app = createFastify({ logger: false });
    registerCompression(app);
    const smallBody = { ok: true, message: 'below 1024 bytes' };
    app.get('/small', async () => smallBody);

    const res = await app.inject({
      method: 'GET',
      url: '/small',
      headers: { 'accept-encoding': 'br, gzip' },
    });
    expect(res.headers['content-encoding']).toBeUndefined();
    expect(res.json()).toEqual(smallBody);
    await app.close();

    const customApp = createFastify({ logger: false });
    registerCompression(customApp, { threshold: 20, encodings: ['gzip'] });
    const mediumBody = { message: 'a'.repeat(120) };
    customApp.get('/medium', async () => mediumBody);

    const customRes = await customApp.inject({
      method: 'GET',
      url: '/medium',
      headers: { 'accept-encoding': 'br, gzip' },
    });
    expect(customRes.headers['content-encoding']).toBe('gzip');
    expect(JSON.parse(gunzipSync(customRes.rawPayload).toString('utf8'))).toEqual(mediumBody);
    await customApp.close();
  });

  it('weakens strong ETag on compression, preserves existing Vary, and skips ETag change when uncompressed', async () => {
    const app = createFastify({ logger: false });
    registerCompression(app);
    const body = makeLargeJsonPayload();

    app.get('/etag-strong', async (_req, reply) => {
      reply.header('etag', '"strong-123"').header('vary', 'Origin');
      return body;
    });
    app.get('/etag-weak', async (_req, reply) => {
      reply.header('etag', 'W/"already-weak"');
      return body;
    });

    const compressed = await app.inject({
      method: 'GET',
      url: '/etag-strong',
      headers: { 'accept-encoding': 'br' },
    });
    expect(compressed.headers['content-encoding']).toBe('br');
    expect(compressed.headers.etag).toBe('W/"strong-123"');
    expect(compressed.headers.vary).toBe('Origin, Accept-Encoding');

    const uncompressed = await app.inject({
      method: 'GET',
      url: '/etag-strong',
    });
    expect(uncompressed.headers['content-encoding']).toBeUndefined();
    expect(uncompressed.headers.etag).toBe('"strong-123"');
    expect(uncompressed.headers.vary).toBe('Origin, Accept-Encoding');

    const weak = await app.inject({
      method: 'GET',
      url: '/etag-weak',
      headers: { 'accept-encoding': 'gzip' },
    });
    expect(weak.headers['content-encoding']).toBe('gzip');
    expect(weak.headers.etag).toBe('W/"already-weak"');

    await app.close();
  });

  it('enforces all safety guards: q=0, no-transform, 204, 304, HEAD, already-encoded, binary, streams, incompressible', async () => {
    const app = createFastify({ logger: false });
    registerCompression(app);
    const body = makeLargeJsonPayload();

    app.get('/json', async () => body);
    app.get('/no-transform', async (_req, reply) => {
      reply.header('cache-control', 'public, no-transform, max-age=60');
      return body;
    });
    app.get('/no-content', async (_req, reply) => {
      reply.status(204).send();
    });
    app.get('/not-modified', async (_req, reply) => {
      reply.status(304).send();
    });
    app.get('/pre-encoded', async (_req, reply) => {
      const gz = gzipSync(Buffer.from(JSON.stringify(body)));
      reply.header('content-encoding', 'gzip').type('application/json').send(gz);
    });
    app.get('/binary', async (_req, reply) => {
      reply.type('application/octet-stream').send(Buffer.alloc(4096, 0x41));
    });
    app.get('/png', async (_req, reply) => {
      reply.type('image/png').send(Buffer.alloc(4096, 0x42));
    });
    app.get('/sse-buffered', async (_req, reply) => {
      reply.type('text/event-stream').send(`data: ${'hello '.repeat(500)}\n\n`);
    });
    app.get('/stream', async (_req, reply) => {
      const stream = Readable.from([JSON.stringify(body)]);
      return reply.type('application/json').send(stream);
    });
    app.get('/incompressible', async (_req, reply) => {
      // High-entropy random bytes encoded as latin1/buffer with text/plain header:
      // compressed output is larger than or equal to original so compression must be skipped.
      const random = randomBytes(2048);
      reply.type('text/plain').header('etag', '"rand-1"').send(random);
    });

    const rejected = await app.inject({
      method: 'GET',
      url: '/json',
      headers: { 'accept-encoding': 'br;q=0, gzip;q=0' },
    });
    expect(rejected.headers['content-encoding']).toBeUndefined();
    expect(rejected.json()).toEqual(body);

    const noTransform = await app.inject({
      method: 'GET',
      url: '/no-transform',
      headers: { 'accept-encoding': 'br, gzip' },
    });
    expect(noTransform.headers['content-encoding']).toBeUndefined();

    const status204 = await app.inject({
      method: 'GET',
      url: '/no-content',
      headers: { 'accept-encoding': 'br, gzip' },
    });
    expect(status204.statusCode).toBe(204);
    expect(status204.headers['content-encoding']).toBeUndefined();

    const status304 = await app.inject({
      method: 'GET',
      url: '/not-modified',
      headers: { 'accept-encoding': 'br, gzip' },
    });
    expect(status304.statusCode).toBe(304);
    expect(status304.headers['content-encoding']).toBeUndefined();

    const headRes = await app.inject({
      method: 'HEAD',
      url: '/json',
      headers: { 'accept-encoding': 'br, gzip' },
    });
    expect(headRes.statusCode).toBe(200);
    expect(headRes.headers['content-encoding']).toBeUndefined();

    const preEncoded = await app.inject({
      method: 'GET',
      url: '/pre-encoded',
      headers: { 'accept-encoding': 'br, gzip' },
    });
    expect(preEncoded.headers['content-encoding']).toBe('gzip');
    expect(JSON.parse(gunzipSync(preEncoded.rawPayload).toString('utf8'))).toEqual(body);

    const binaryRes = await app.inject({
      method: 'GET',
      url: '/binary',
      headers: { 'accept-encoding': 'br, gzip' },
    });
    expect(binaryRes.headers['content-encoding']).toBeUndefined();
    expect(binaryRes.rawPayload.byteLength).toBe(4096);

    const pngRes = await app.inject({
      method: 'GET',
      url: '/png',
      headers: { 'accept-encoding': 'br, gzip' },
    });
    expect(pngRes.headers['content-encoding']).toBeUndefined();

    const sseRes = await app.inject({
      method: 'GET',
      url: '/sse-buffered',
      headers: { 'accept-encoding': 'br, gzip' },
    });
    expect(sseRes.headers['content-encoding']).toBeUndefined();
    expect(sseRes.body.startsWith('data: ')).toBe(true);

    const streamRes = await app.inject({
      method: 'GET',
      url: '/stream',
      headers: { 'accept-encoding': 'br, gzip' },
    });
    expect(streamRes.headers['content-encoding']).toBeUndefined();
    expect(streamRes.json()).toEqual(body);

    const incompRes = await app.inject({
      method: 'GET',
      url: '/incompressible',
      headers: { 'accept-encoding': 'br, gzip' },
    });
    expect(incompRes.headers['content-encoding']).toBeUndefined();
    expect(incompRes.headers.etag).toBe('"rand-1"');
    expect(incompRes.rawPayload.byteLength).toBe(2048);

    await app.close();
  });

  it('never compresses or buffers live SSE text/event-stream chunks over real HTTP', async () => {
    const app = createFastify({ logger: false });
    registerCompression(app);

    app.get('/sse-live', async (_req, reply) => {
      reply.raw.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      reply.raw.write(`data: ${'chunk-1-'.repeat(200)}\n\n`);
      await new Promise((r) => setTimeout(r, 30));
      reply.raw.write(`data: ${'chunk-2-'.repeat(200)}\n\n`);
      reply.raw.end();
    });

    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address();
    const port = typeof address === 'object' && address ? address.port : 0;

    const result = await new Promise<{
      contentEncoding: string | undefined;
      chunks: string[];
      chunkArrivalGapMs: number;
    }>((resolve, reject) => {
      const req = http.get(
        {
          host: '127.0.0.1',
          port,
          path: '/sse-live',
          headers: { 'accept-encoding': 'br, gzip' },
        },
        (res) => {
          const chunks: string[] = [];
          const timestamps: number[] = [];
          res.on('data', (chunk: Buffer) => {
            chunks.push(chunk.toString('utf8'));
            timestamps.push(Date.now());
          });
          res.on('end', () => {
            resolve({
              contentEncoding: res.headers['content-encoding'],
              chunks,
              chunkArrivalGapMs:
                timestamps.length >= 2
                  ? (timestamps[timestamps.length - 1] ?? 0) - (timestamps[0] ?? 0)
                  : 0,
            });
          });
        },
      );
      req.on('error', reject);
    });

    expect(result.contentEncoding).toBeUndefined();
    expect(result.chunks.length).toBeGreaterThanOrEqual(2);
    expect(result.chunks.join('')).toContain('chunk-1-');
    expect(result.chunks.join('')).toContain('chunk-2-');
    expect(result.chunkArrivalGapMs).toBeGreaterThanOrEqual(15);

    await app.close();
  });

  it('wires compression into createServer by default and allows disabling with compression: false', async () => {
    const capabilities = new CapabilityRegistry();
    const listRecords = defineCapability({
      name: 'listRecords',
      domain: 'billing',
      kind: 'query',
      description: 'Return a large JSON list',
      access: { public: true },
      input: z.object({}),
      output: z.object({
        items: z.array(
          z.object({
            id: z.string(),
            name: z.string(),
            description: z.string(),
            status: z.string(),
          }),
        ),
      }),
      effects: { data: [], events: [], external: [], ai: false },
      audit: { enabled: false },
      handler: async () => makeLargeJsonPayload(50),
    });
    capabilities.register(listRecords as never);

    const enabledServer = createServer({
      config: makeTestConfig(),
      db: {} as never,
      capabilities,
      entities: new EntityRegistry(),
      events: new EventRegistry(),
      consumers: new ConsumerRegistry(),
      flows: new FlowRegistry(),
    });

    const compressed = await enabledServer.app.inject({
      method: 'GET',
      url: '/api/billing/list-records',
      headers: { 'accept-encoding': 'gzip, deflate, br' },
    });
    expect(compressed.statusCode).toBe(200);
    expect(compressed.headers['content-encoding']).toBe('br');
    expect(compressed.headers.vary).toBe('Accept-Encoding');
    const decoded = JSON.parse(brotliDecompressSync(compressed.rawPayload).toString('utf8'));
    expect(decoded.data.items).toHaveLength(50);
    await enabledServer.stop();

    const disabledServer = createServer({
      config: makeTestConfig(),
      db: {} as never,
      capabilities,
      entities: new EntityRegistry(),
      events: new EventRegistry(),
      consumers: new ConsumerRegistry(),
      flows: new FlowRegistry(),
      compression: false,
    });

    const plain = await disabledServer.app.inject({
      method: 'GET',
      url: '/api/billing/list-records',
      headers: { 'accept-encoding': 'gzip, deflate, br' },
    });
    expect(plain.statusCode).toBe(200);
    expect(plain.headers['content-encoding']).toBeUndefined();
    expect(plain.json().data.items).toHaveLength(50);
    await disabledServer.stop();
  });

  it('safely compresses async routes that call reply.send() without returning reply', async () => {
    const app = createFastify({ logger: false });
    registerCompression(app);
    const body = makeLargeJsonPayload(40);
    const expectedJson = JSON.stringify(body);

    app.get('/no-return-reply', async (_req, reply) => {
      reply.status(200).send(body);
    });

    const res = await app.inject({
      method: 'GET',
      url: '/no-return-reply',
      headers: { 'accept-encoding': 'br, gzip' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-encoding']).toBe('br');
    expect(brotliDecompressSync(res.rawPayload).toString('utf8')).toBe(expectedJson);

    await app.close();
  });
});
