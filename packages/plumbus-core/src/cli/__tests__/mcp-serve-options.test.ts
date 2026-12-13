import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CapabilityRegistry } from '../../execution/capability-registry.js';

/** Installed `@plumbus/mcp` stand-in; `guardVersion` undefined models a pre-guard runtime. */
const runtime = vi.hoisted(() => ({
  guardVersion: 2 as number | undefined,
  startStdioServer: vi.fn(async () => ({})),
  startHttpServer: vi.fn(async () => ({ close: async () => {} })),
}));

vi.mock('@plumbus/mcp', () => ({
  get MCP_REQUEST_GUARD_VERSION() {
    return runtime.guardVersion;
  },
  createMcpServer: vi.fn(),
  createMcpServerForCaller: vi.fn(),
  startStdioServer: runtime.startStdioServer,
  startHttpServer: runtime.startHttpServer,
}));

vi.mock('../mcp-serve-context.js', () => ({
  buildMcpServeContext: vi.fn(async () => ({
    capabilities: new CapabilityRegistry(),
    db: {},
    routeConfig: { authAdapter: { authenticate: async () => null }, createDependencies: vi.fn() },
    jobQueue: undefined,
    closeQueues: async () => {},
    closeDb: async () => {},
  })),
}));

const { registerMcpCommand } = await import('../commands/mcp.js');

class ExitCalled extends Error {
  constructor(readonly code: number | undefined) {
    super(`process.exit(${String(code)})`);
  }
}

async function serve(...args: string[]): Promise<void> {
  const program = new Command();
  program.exitOverride();
  registerMcpCommand(program);
  await program.parseAsync(['node', 'plumbus', 'mcp', 'serve', ...args]);
}

beforeEach(() => {
  runtime.guardVersion = 2;
  runtime.startStdioServer.mockClear();
  runtime.startHttpServer.mockClear();
  vi.stubEnv('PLUMBUS_MCP_PORT', '3100');
  vi.spyOn(process, 'exit').mockImplementation((code) => {
    throw new ExitCalled(typeof code === 'number' ? code : undefined);
  });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(process, 'on').mockImplementation(() => process);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('plumbus mcp serve — HTTP hardening options', () => {
  it('ignores invalid HTTP-only env vars for stdio', async () => {
    vi.stubEnv('PLUMBUS_MCP_ALLOWED_HOSTS', '');
    vi.stubEnv('PLUMBUS_MCP_MAX_SESSIONS_PER_PRINCIPAL', 'abc');
    await serve('--stdio');
    expect(runtime.startStdioServer).toHaveBeenCalledOnce();
    expect(process.exit).not.toHaveBeenCalled();
  });

  it('refuses to start over HTTP when an env var is set but empty', async () => {
    vi.stubEnv('PLUMBUS_MCP_ALLOWED_HOSTS', '');
    await expect(serve('--http')).rejects.toThrow(ExitCalled);
    expect(process.exit).toHaveBeenCalledWith(1);
    expect(runtime.startHttpServer).not.toHaveBeenCalled();
  });

  it('forwards validated options to startHttpServer', async () => {
    await serve(
      '--http',
      '--allowed-host',
      'mcp.example.com',
      '--max-sessions-per-principal',
      '64',
    );
    expect(runtime.startHttpServer).toHaveBeenCalledWith(
      expect.objectContaining({ allowedHosts: ['mcp.example.com'], maxSessionsPerPrincipal: 64 }),
    );
  });

  it('fails clearly instead of silently dropping hardening on a runtime without the guard', async () => {
    runtime.guardVersion = undefined;
    await expect(serve('--http', '--allowed-host', 'mcp.example.com')).rejects.toThrow(ExitCalled);
    expect(process.exit).toHaveBeenCalledWith(1);
    expect(runtime.startHttpServer).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/does not support/));
  });

  it('still starts a runtime without the guard when no hardening option is given', async () => {
    runtime.guardVersion = undefined;
    await serve('--http');
    expect(runtime.startHttpServer).toHaveBeenCalledOnce();
  });
});
