import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface FakeS3 {
  endpoint: string;
  /** Stored bytes by `bucket/key`; change them to simulate damage. */
  objects: Map<string, { body: Buffer; headers: Record<string, string> }>;
  requests: Array<{ method: string; path: string; headers: Record<string, unknown> }>;
  /** Answer the next requests with these statuses instead of serving them. */
  failNext: number[];
  /** Behave like a service that accepts `If-None-Match` and ignores it. */
  ignoreConditions: boolean;
  close(): Promise<void>;
}

/** The parts of the S3 HTTP API the provider uses, spoken to through the real AWS SDK. */
export async function startFakeS3(): Promise<FakeS3> {
  const state: Omit<FakeS3, 'endpoint' | 'close'> = {
    objects: new Map(),
    requests: [],
    failNext: [],
    ignoreConditions: false,
  };
  const server = createServer(async (request, response) => {
    const path = decodeURIComponent((request.url ?? '/').split('?')[0] ?? '').slice(1);
    state.requests.push({ method: request.method ?? '', path, headers: request.headers });
    const parts: Buffer[] = [];
    try {
      for await (const part of request) parts.push(part as Buffer);
    } catch {
      return; // the client went away: S3 stores nothing either
    }
    const fail = (status: number, code: string) => {
      response.writeHead(status, { 'content-type': 'application/xml' });
      response.end(request.method === 'HEAD' ? '' : `<Error><Code>${code}</Code></Error>`);
    };
    const forced = state.failNext.shift();
    if (forced !== undefined) return fail(forced, 'Forced');

    if (request.method === 'PUT') {
      const body = Buffer.concat(parts);
      const checksum = createHash('sha256').update(body).digest('base64');
      if (request.headers['x-amz-checksum-sha256'] !== checksum) return fail(400, 'BadDigest');
      if (
        request.headers['if-none-match'] === '*' &&
        state.objects.has(path) &&
        !state.ignoreConditions
      ) {
        return fail(412, 'PreconditionFailed');
      }
      const headers: Record<string, string> = {
        'content-type': String(request.headers['content-type'] ?? 'binary/octet-stream'),
      };
      for (const [name, value] of Object.entries(request.headers)) {
        if (name.startsWith('x-amz-meta-')) headers[name] = String(value);
      }
      state.objects.set(path, { body, headers });
      response.writeHead(200);
      return response.end();
    }
    const found = state.objects.get(path);
    if (!found) return fail(404, 'NoSuchKey');
    response.writeHead(200, { ...found.headers, 'content-length': String(found.body.length) });
    response.end(request.method === 'HEAD' ? undefined : found.body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return Object.assign(state, {
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  });
}
