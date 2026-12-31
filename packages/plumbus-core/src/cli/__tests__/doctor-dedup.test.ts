import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as net from 'node:net';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PlumbusConfig } from '../../types/config.js';
import type { DiscoveredResources } from '../discover.js';

const mockLoadAppConfig = vi.fn<() => Promise<PlumbusConfig>>();
const mockDiscoverResources = vi.fn<() => Promise<DiscoveredResources>>();

vi.mock('../../config/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../config/index.js')>();
  return {
    ...actual,
    loadAppConfig: (...args: unknown[]) => mockLoadAppConfig(...(args as [])),
  };
});

vi.mock('../discover.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../discover.js')>();
  return {
    ...actual,
    discoverResources: (...args: unknown[]) => mockDiscoverResources(...(args as [])),
  };
});

const {
  checkEventHandlerTriggers,
  checkMcpPublicCapabilityFootgun,
  checkMcpSkillFilesFresh,
  checkPostgreSQL,
  checkRedis,
  checkRequiredPostgresExtensions,
  checkSplitDeployWorker,
  runFullDoctorChecks,
} = await import('../commands/doctor.js');

function emptyResources(): DiscoveredResources {
  return {
    capabilities: [],
    entities: [],
    flows: [],
    events: [],
    prompts: [],
    decisions: [],
    translations: [],
    schemas: {},
  };
}

function makeConfig(port: number): PlumbusConfig {
  return {
    environment: 'development',
    database: {
      host: '127.0.0.1',
      port,
      database: 'test',
      user: 'postgres',
      password: 'pw',
      ssl: false,
      sslEnforce: false,
      poolSize: 5,
      poolEnforce: false,
    },
    queue: {
      host: '127.0.0.1',
      port,
      prefix: 'plumbus:development',
    },
    auth: { provider: 'jwt' },
    execution: { transactionalOutbox: true },
  };
}

const dirs: string[] = [];
const origRole = process.env.PLUMBUS_RUNTIME_ROLE;

afterEach(() => {
  vi.restoreAllMocks();
  mockLoadAppConfig.mockReset();
  mockDiscoverResources.mockReset();
  if (origRole === undefined) delete process.env.PLUMBUS_RUNTIME_ROLE;
  else process.env.PLUMBUS_RUNTIME_ROLE = origRole;
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createDoctorFixtureDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'plumbus-doctor-dedup-'));
  dirs.push(dir);
  mkdirSync(path.join(dir, 'config'), { recursive: true });
  mkdirSync(path.join(dir, 'node_modules', '@plumbus', 'mcp'), { recursive: true });
  writeFileSync(path.join(dir, 'config', 'app.config.ts'), 'export default {};\n', 'utf-8');
  writeFileSync(
    path.join(dir, 'node_modules', '@plumbus', 'mcp', 'package.json'),
    '{"name":"@plumbus/mcp","version":"0.7.0"}\n',
    'utf-8',
  );
  return dir;
}

describe('runFullDoctorChecks deduplication', () => {
  it('calls loadAppConfig() once and discoverResources() once across all checks', async () => {
    const server = net.createServer((socket) => socket.end());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as net.AddressInfo;

    const dir = createDoctorFixtureDir();
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    process.env.PLUMBUS_RUNTIME_ROLE = 'api';

    mockLoadAppConfig.mockResolvedValue(makeConfig(port));
    mockDiscoverResources.mockResolvedValue(emptyResources());

    try {
      const checks = await runFullDoctorChecks();
      expect(mockLoadAppConfig).toHaveBeenCalledTimes(1);
      expect(mockDiscoverResources).toHaveBeenCalledTimes(1);

      const byName = Object.fromEntries(checks.map((c) => [c.name, c]));
      expect(byName.postgresql?.status).toBe('ok');
      expect(byName.redis?.status).toBe('ok');
      expect(byName['mcp.no-public-tools']?.status).toBe('ok');
      expect(byName['mcp.skill-files']?.status).toBe('ok');
      expect(byName['split-deploy']?.status).toBe('ok');
      expect(byName['event-handler-triggers']?.status).toBe('ok');
    } finally {
      server.close();
    }
  });

  it('degrades gracefully to warn checks when shared discoverResources() rejects', async () => {
    const server = net.createServer((socket) => socket.end());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as net.AddressInfo;

    const dir = createDoctorFixtureDir();
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    process.env.PLUMBUS_RUNTIME_ROLE = 'api';

    mockLoadAppConfig.mockResolvedValue(makeConfig(port));
    mockDiscoverResources.mockRejectedValue(new Error('broken decision module'));

    try {
      const checks = await runFullDoctorChecks();
      expect(mockLoadAppConfig).toHaveBeenCalledTimes(1);
      expect(mockDiscoverResources).toHaveBeenCalledTimes(1);

      const byName = Object.fromEntries(checks.map((c) => [c.name, c]));
      expect(byName['postgresql-extensions']?.status).toBe('warn');
      expect(byName['postgresql-extensions']?.message).toContain('broken decision module');
      expect(byName['mcp.no-public-tools']?.status).toBe('warn');
      expect(byName['mcp.skill-files']?.status).toBe('warn');
      expect(byName['split-deploy']?.status).toBe('warn');
      expect(byName['event-handler-triggers']?.status).toBe('warn');
    } finally {
      server.close();
    }
  });

  it('keeps individual check functions backwards-compatible when called standalone', async () => {
    const server = net.createServer((socket) => socket.end());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as net.AddressInfo;

    const dir = createDoctorFixtureDir();
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    process.env.PLUMBUS_RUNTIME_ROLE = 'api';

    mockLoadAppConfig.mockResolvedValue(makeConfig(port));
    mockDiscoverResources.mockResolvedValue(emptyResources());

    try {
      expect((await checkPostgreSQL()).status).toBe('ok');
      expect((await checkRedis()).status).toBe('ok');
      expect(await checkRequiredPostgresExtensions()).toBeNull();
      expect((await checkMcpPublicCapabilityFootgun())?.status).toBe('ok');
      expect((await checkMcpSkillFilesFresh())?.status).toBe('ok');
      expect((await checkSplitDeployWorker()).status).toBe('ok');
      expect((await checkEventHandlerTriggers()).status).toBe('ok');
      expect(mockLoadAppConfig).toHaveBeenCalledTimes(2);
      expect(mockDiscoverResources).toHaveBeenCalledTimes(5);
    } finally {
      server.close();
    }
  });
});
