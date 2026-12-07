import { describe, expect, it, vi } from 'vitest';
import { startMcpStdio } from '../commands/mcp.js';

const config = {
  registry: {},
  db: {},
  authAdapter: { authenticate: async () => null },
  createDependencies: () => ({}),
  server: { name: 'app-mcp', version: '1.2.3', instructions: 'Hello' },
} as never;

describe('startMcpStdio', () => {
  it('builds a prebuilt server for an mcp 0.7.1-shaped module (no createMcpServerForCaller)', async () => {
    const server = { connect: vi.fn(async () => {}) };
    // Shape of @plumbus/mcp 0.7.1: startStdioServer reads options.server.connect.
    const legacy = {
      createMcpServer: vi.fn(() => server),
      startStdioServer: vi.fn(async (options: { server: { connect: () => Promise<void> } }) => {
        await options.server.connect();
        return {};
      }),
    };
    await startMcpStdio(legacy as never, config);
    expect(legacy.createMcpServer).toHaveBeenCalledWith(config, {
      name: 'app-mcp',
      version: '1.2.3',
    });
    expect(legacy.startStdioServer).toHaveBeenCalledWith({ server });
    expect(server.connect).toHaveBeenCalledTimes(1);
  });

  it('passes the config to mcp 0.7.2+ so the server is built for the stdio principal', async () => {
    const current = {
      createMcpServer: vi.fn(),
      createMcpServerForCaller: vi.fn(),
      startStdioServer: vi.fn(async () => ({})),
    };
    await startMcpStdio(current as never, config);
    expect(current.startStdioServer).toHaveBeenCalledWith({ config });
    expect(current.createMcpServer).not.toHaveBeenCalled();
  });
});
