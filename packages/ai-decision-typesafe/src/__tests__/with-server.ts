import { createServer, type RequestListener } from 'node:http';
import { once } from 'node:events';
import { expect } from 'vitest';

export async function withServer(
  handler: RequestListener,
  run: (baseUrl: string) => Promise<void>,
) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') return expect.fail();
  try {
    await run(`http://127.0.0.1:${address.port}/proxy/v1`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
