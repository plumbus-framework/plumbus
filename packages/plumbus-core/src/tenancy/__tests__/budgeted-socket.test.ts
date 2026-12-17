import { type AddressInfo, createServer } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createSharedConnectionBudget } from '../connection-budget.js';
import { budgetedSocket } from '../data-plane-connection.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups
      .pop()?.()
      .catch(() => undefined);
  }
});

async function startTcpServer(): Promise<{ port: number }> {
  const server = createServer((conn) => {
    conn.resume();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  );
  return { port: (server.address() as AddressInfo).port };
}

describe('budgetedSocket', () => {
  it('sets socket.host and socket.port for TLS SNI and releases the budget slot after removeAllListeners()', async () => {
    const { port } = await startTcpServer();
    const shared = createSharedConnectionBudget({ max: 1, waitMs: 500 });
    const open = budgetedSocket(shared.forTenant('tenant-a'), 5);

    const socket = (await open({
      host: ['127.0.0.1'],
      port: [port],
    })) as Awaited<ReturnType<typeof open>> & { host?: string; port?: number };

    expect(socket.host).toBe('127.0.0.1');
    expect(socket.port).toBe(port);
    expect(shared.stats().open).toBe(1);

    // postgres.js's secure() calls socket.removeAllListeners() right before tls.connect({ socket }).
    socket.removeAllListeners();
    expect(shared.stats().open).toBe(1);

    await new Promise<void>((resolve) => {
      socket.once('close', () => resolve());
      socket.destroy();
    });

    expect(shared.stats().open).toBe(0);

    // Re-acquiring proves the single budget slot was not leaked.
    const second = await open({ host: ['127.0.0.1'], port: [port] });
    expect(shared.stats().open).toBe(1);
    await new Promise<void>((resolve) => {
      second.once('close', () => resolve());
      second.destroy();
    });
    expect(shared.stats().open).toBe(0);
  });

  it('releases the budget slot exactly once even if removeAllListeners("close") is called multiple times', async () => {
    const { port } = await startTcpServer();
    const shared = createSharedConnectionBudget({ max: 2, waitMs: 500 });
    const open = budgetedSocket(shared.forTenant('tenant-b'), 5);

    const socket = await open({ host: ['127.0.0.1'], port: [port] });
    socket.removeAllListeners('close');
    socket.removeAllListeners();

    await new Promise<void>((resolve) => {
      socket.once('close', () => resolve());
      socket.destroy();
    });

    expect(shared.stats().open).toBe(0);
  });

  it('releases the budget slot when the TCP connection fails', async () => {
    const shared = createSharedConnectionBudget({ max: 1, waitMs: 500 });
    const open = budgetedSocket(shared.forTenant('tenant-c'), 2);

    // Bind and immediately close to get an unused local port.
    const { port } = await startTcpServer();
    await cleanups.pop()?.();

    await expect(open({ host: ['127.0.0.1'], port: [port] })).rejects.toThrow();
    expect(shared.stats().open).toBe(0);
  });
});
