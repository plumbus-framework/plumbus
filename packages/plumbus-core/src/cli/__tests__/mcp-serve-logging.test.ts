import { Command } from 'commander';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { loadAppConfig, loadConfig } from '../../config/index.js';
import { registerMcpCommand } from '../commands/mcp.js';
import { discoverResources } from '../discover.js';

vi.mock('../../config/app-config.js', () => ({ loadAppConfig: vi.fn() }));
vi.mock('../discover.js', () => ({ discoverResources: vi.fn() }));
vi.mock('../../runtime/load-extensions.js', () => ({ loadServerExtensions: async () => ({}) }));
vi.mock('../../data/connection.js', () => ({
  resolveDatabaseConnection: async () => ({ db: {} }),
  closeDatabaseConnection: vi.fn(),
}));
const { startStdioServer, startHttpServer } = vi.hoisted(() => ({
  startStdioServer: vi.fn(),
  startHttpServer: vi.fn(),
}));
vi.mock('@plumbus/mcp', () => ({
  MCP_REQUEST_GUARD_VERSION: 2,
  createMcpServerForCaller: vi.fn(),
  startStdioServer,
  startHttpServer,
}));

beforeEach(() => {
  startHttpServer.mockResolvedValue({ close: vi.fn() });
  vi.spyOn(process, 'on').mockReturnValue(process);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

async function serve(args: string[], withTool: boolean) {
  vi.mocked(loadAppConfig).mockResolvedValue(
    loadConfig({
      env: {
        QUEUE_BACKEND: 'memory',
        ...(withTool ? { AUTH_SECRET: 'test-secret-that-is-long-enough-for-production' } : {}),
      },
    }),
  );
  vi.mocked(discoverResources).mockResolvedValue({
    capabilities: withTool ? [{ name: 'hello', domain: 'test', exposeAs: ['mcp'] }] : [],
    events: [],
    entities: [],
    flows: [],
    prompts: [],
  } as never);
  const program = new Command();
  registerMcpCommand(program);
  await program.parseAsync(['mcp', 'serve', ...args], { from: 'user' });
  const runtime = args.includes('--http') ? startHttpServer : startStdioServer;
  expect(runtime).toHaveBeenCalledOnce();
  const config = runtime.mock.calls[0]?.[0].config;
  config
    .createDependencies({ userId: 'u1', roles: [], scopes: [], provider: 'test' })
    .logger.info('tool log');
}

it.each([
  { args: [], withTool: false, warning: 'anonymous', tools: 'zero tools' },
  { args: ['--stdio'], withTool: true, warning: 'AUTH_SECRET', tools: 'Exposing 1 MCP tool' },
])('reserves stdout for the MCP protocol with $args', async ({
  args,
  withTool,
  warning,
  tools,
}) => {
  await serve(args, withTool);
  expect(console.log).not.toHaveBeenCalled();
  expect(console.info).not.toHaveBeenCalled();
  const stderr = [...vi.mocked(console.warn).mock.calls, ...vi.mocked(console.error).mock.calls]
    .flat()
    .join('\n');
  expect(stderr).toContain(warning);
  expect(stderr).toContain(tools);
  expect(stderr).toContain('MCP stdio server');
  expect(stderr).toContain('tool log');
});

it('retains HTTP startup and capability logging on stdout', async () => {
  await serve(['--http'], true);
  expect(console.log).toHaveBeenCalledWith(expect.stringContaining('Exposing 1 MCP tool'));
  expect(console.log).toHaveBeenCalledWith(expect.stringContaining('AUTH_SECRET'));
  expect(console.info).toHaveBeenCalledWith(expect.stringContaining('tool log'));
});
