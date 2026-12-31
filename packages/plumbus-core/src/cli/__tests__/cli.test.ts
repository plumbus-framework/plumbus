import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { describe, expect, it, vi } from 'vitest';
import { createCli } from '../cli.js';

const require = createRequire(import.meta.url);
const pkg = require('../../../package.json') as { version: string };

vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:child_process')>();
  return {
    ...original,
    execFileSync: vi.fn(original.execFileSync),
  };
});

vi.mock('../utils.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../utils.js')>();
  return {
    ...original,
    assertInsidePlumbusProject: vi.fn(),
  };
});

/** Reset the mocked assertInsidePlumbusProject and return it. */
async function getMockedAssert() {
  const { assertInsidePlumbusProject } = await import('../utils.js');
  const mockedAssert = vi.mocked(assertInsidePlumbusProject);
  mockedAssert.mockReset();
  return mockedAssert;
}

/** Find a top-level command on the program by name. */
function findCommand(program: Command, name: string) {
  return (program as any).commands.find((c: any) => c.name() === name);
}

/** Find a nested subcommand (e.g. "create" under "db"). */
function findSubcommand(program: Command, parentName: string, childName: string) {
  const parent = findCommand(program, parentName);
  return parent?.commands?.find((c: any) => c.name() === childName);
}

describe('CLI', () => {
  it('creates a program with correct name and version', () => {
    const program = createCli();
    expect(program.name()).toBe('plumbus');
    expect(program.version()).toBe(pkg.version);
  });

  it('registers all expected commands', () => {
    const program = createCli();
    const commandNames = (program as any).commands.map((c: any) => c.name());
    expect(commandNames).toContain('create');
    expect(commandNames).toContain('init');
    expect(commandNames).toContain('capability');
    expect(commandNames).toContain('flow');
    expect(commandNames).toContain('compile-flows');
    expect(commandNames).toContain('entity');
    expect(commandNames).toContain('event');
    expect(commandNames).toContain('prompt');
    expect(commandNames).toContain('generate');
    expect(commandNames).toContain('migrate');
    expect(commandNames).toContain('db');
    expect(commandNames).toContain('verify');
    expect(commandNames).toContain('certify');
    expect(commandNames).toContain('agent');
    expect(commandNames).toContain('rag');
    expect(commandNames).toContain('ui');
    expect(commandNames).toContain('upgrade');
    expect(commandNames).toContain('doctor');
  });

  it('registers flow schedule list subcommand', () => {
    const program = createCli();
    const schedule = findSubcommand(program, 'flow', 'schedule');
    expect(schedule).toBeDefined();
    const list = schedule?.commands?.find((c: { name: () => string }) => c.name() === 'list');
    expect(list).toBeDefined();
  });

  describe('preAction project guard', () => {
    it('skips guard for exempt command: create', async () => {
      const mockedAssert = await getMockedAssert();
      const program = createCli();
      findCommand(program, 'create')?.action(() => {});
      program.exitOverride();
      await program.parseAsync(['node', 'plumbus', 'create', 'my-app']);
      expect(mockedAssert).not.toHaveBeenCalled();
    });

    it('skips guard for exempt command: doctor', async () => {
      const mockedAssert = await getMockedAssert();
      const program = createCli();
      findCommand(program, 'doctor')?.action(() => {});
      program.exitOverride();
      await program.parseAsync(['node', 'plumbus', 'doctor']);
      expect(mockedAssert).not.toHaveBeenCalled();
    });

    it('skips guard for exempt command: init', async () => {
      const mockedAssert = await getMockedAssert();
      const program = createCli();
      findCommand(program, 'init')?.action(() => {});
      program.exitOverride();
      await program.parseAsync(['node', 'plumbus', 'init']);
      expect(mockedAssert).not.toHaveBeenCalled();
    });

    it('asserts project for non-exempt command: entity', async () => {
      const mockedAssert = await getMockedAssert();
      const program = createCli();
      findCommand(program, 'entity')?.action(() => {});
      program.exitOverride();
      await program.parseAsync(['node', 'plumbus', 'entity', 'list']);
      expect(mockedAssert).toHaveBeenCalled();
    });

    it('asserts project for non-exempt command: generate', async () => {
      const mockedAssert = await getMockedAssert();
      const program = createCli();
      findCommand(program, 'generate')?.action(() => {});
      program.exitOverride();
      await program.parseAsync(['node', 'plumbus', 'generate']);
      expect(mockedAssert).toHaveBeenCalled();
    });

    it('asserts project for non-exempt command: verify', async () => {
      const mockedAssert = await getMockedAssert();
      const program = createCli();
      findCommand(program, 'verify')?.action(() => {});
      program.exitOverride();
      await program.parseAsync(['node', 'plumbus', 'verify']);
      expect(mockedAssert).toHaveBeenCalled();
    });

    it('resolves top-level command for nested subcommands (translation status)', async () => {
      const mockedAssert = await getMockedAssert();
      const program = createCli();
      findSubcommand(program, 'translation', 'status')?.action(() => {});
      program.exitOverride();
      await program.parseAsync(['node', 'plumbus', 'translation', 'status']);
      expect(mockedAssert).toHaveBeenCalled();
    });

    it('does not confuse nested "create" subcommand with exempt top-level "create" (db create)', async () => {
      const mockedAssert = await getMockedAssert();
      const program = createCli();
      findSubcommand(program, 'db', 'create')?.action(() => {});
      program.exitOverride();
      await program.parseAsync(['node', 'plumbus', 'db', 'create']);
      expect(mockedAssert).toHaveBeenCalled();
    });
  });

  describe('lazy command registration parity & dispatch', () => {
    function snapshotCommandTree(cmd: Command): Record<string, unknown> {
      const internal = cmd as unknown as {
        _defaultCommandName?: string;
        _allowUnknownOption?: boolean;
        _allowExcessArguments?: boolean;
      };
      return {
        name: cmd.name(),
        aliases: cmd.aliases(),
        description: cmd.description(),
        defaultCommandName: internal._defaultCommandName ?? null,
        allowUnknownOption: Boolean(internal._allowUnknownOption),
        allowExcessArguments: Boolean(internal._allowExcessArguments),
        args: cmd.registeredArguments.map((a) => ({
          name: a.name(),
          required: a.required,
          variadic: a.variadic,
          description: a.description,
          defaultValue: a.defaultValue,
        })),
        options: cmd.options.map((o) => ({
          flags: o.flags,
          description: o.description,
          defaultValue: o.defaultValue,
          required: o.required,
          mandatory: o.mandatory,
        })),
        commands: cmd.commands.map((sub) => snapshotCommandTree(sub)),
      };
    }

    it('matches eager command registration tree 100% (drift guard)', async () => {
      const cmds = await import('../commands/index.js');
      const eager = new Command()
        .name('plumbus')
        .description('Plumbus Framework CLI — AI-native, contract-driven TypeScript applications')
        .version(pkg.version);

      cmds.registerCreateCommand(eager);
      cmds.registerInitCommand(eager);
      cmds.registerCapabilityCommand(eager);
      cmds.registerFlowCommand(eager);
      cmds.registerCompileFlowsCommand(eager);
      cmds.registerEntityCommand(eager);
      cmds.registerEventCommand(eager);
      cmds.registerPromptCommand(eager);
      cmds.registerGenerateCommand(eager);
      cmds.registerMcpCommand(eager);
      cmds.registerPaymentsCommand(eager);
      cmds.registerVoiceCommand(eager);
      cmds.registerApiCommand(eager);
      cmds.registerMigrateCommand(eager);
      cmds.registerDbCommand(eager);
      cmds.registerVerifyCommand(eager);
      cmds.registerCertifyCommand(eager);
      cmds.registerAgentCommand(eager);
      cmds.registerRagCommand(eager);
      cmds.registerRunCommand(eager);
      cmds.registerSeedCommand(eager);
      cmds.registerUiCommand(eager);
      cmds.registerBrowserExtensionCommand(eager);
      cmds.registerUpgradeCommand(eager);
      cmds.registerDoctorCommand(eager);
      cmds.registerDevCommand(eager);
      cmds.registerStartCommand(eager);
      cmds.registerWorkerCommand(eager);
      cmds.registerTestCommand(eager);
      cmds.registerTranslationCommand(eager);
      cmds.registerE2ECommand(eager);

      const lazy = createCli();
      expect(snapshotCommandTree(lazy)).toEqual(snapshotCommandTree(eager));
    });

    it('preserves repeatable option collection on lazy mcp serve', async () => {
      const program = createCli();
      let capturedHosts: string[] | undefined;
      findSubcommand(program, 'mcp', 'serve')?.action((opts: { allowedHost?: string[] }) => {
        capturedHosts = opts.allowedHost;
      });
      program.exitOverride();
      await program.parseAsync([
        'node',
        'plumbus',
        'mcp',
        'serve',
        '--http',
        '--allowed-host',
        'a.example.com',
        '--allowed-host',
        'b.example.com',
      ]);
      expect(capturedHosts).toEqual(['a.example.com', 'b.example.com']);
    });

    it('parses and validates --query-cache-ttl on lazy ui generate', async () => {
      const program = createCli();
      let capturedTtl: unknown;
      findSubcommand(program, 'ui', 'generate')?.action((opts: { queryCacheTtl?: unknown }) => {
        capturedTtl = opts.queryCacheTtl;
      });
      program.exitOverride();
      await program.parseAsync(['node', 'plumbus', 'ui', 'generate', '--query-cache-ttl', '5000']);
      expect(capturedTtl).toBe(5000);

      const badProgram = createCli();
      badProgram.configureOutput({ writeErr: () => {}, writeOut: () => {} });
      badProgram.exitOverride();
      findSubcommand(badProgram, 'ui')?.exitOverride();
      findSubcommand(badProgram, 'ui', 'generate')?.exitOverride();
      await expect(
        badProgram.parseAsync(['node', 'plumbus', 'ui', 'generate', '--query-cache-ttl', 'abc']),
      ).rejects.toThrow(/non-negative integer/);
    });

    it('dynamically imports and dispatches a real command on demand (upgrade --dry-run)', async () => {
      const mockedAssert = await getMockedAssert();
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      try {
        const program = createCli();
        program.exitOverride();
        await program.parseAsync(['node', 'plumbus', 'upgrade', '--dry-run']);
        expect(mockedAssert).toHaveBeenCalledTimes(1);
        expect(logSpy).toHaveBeenCalled();
      } finally {
        logSpy.mockRestore();
      }
    });

    it('dispatches `plumbus test --all` through lazy test -> lazy e2e without unknown command error (eager vs lazy parity)', async () => {
      const { registerTestCommand, registerE2ECommand } = await import('../commands/index.js');
      const mockedExec = vi.mocked(execFileSync);
      const originalExitCode = process.exitCode;
      vi.stubEnv('PLUMBUS_E2E_PORT', '3001');
      const emptyDir = mkdtempSync(join(tmpdir(), 'plumbus-test-all-'));
      const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(emptyDir);
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      try {
        // 1. Eager dispatch
        mockedExec.mockReset().mockImplementation(() => Buffer.from(''));
        process.exitCode = undefined;
        const eager = new Command().name('plumbus').exitOverride();
        registerTestCommand(eager);
        registerE2ECommand(eager);
        await eager.parseAsync(['node', 'plumbus', 'test', '--all']);
        const eagerExecArgs = mockedExec.mock.calls.map((c) => c[1]);
        const eagerErrors = errSpy.mock.calls.map((c) => String(c[0]));

        // 2. Lazy dispatch (real lazy test -> real lazy e2e)
        mockedExec.mockReset().mockImplementation(() => Buffer.from(''));
        logSpy.mockClear();
        errSpy.mockClear();
        process.exitCode = undefined;
        const lazy = createCli().exitOverride();
        await lazy.parseAsync(['node', 'plumbus', 'test', '--all']);
        const lazyExecArgs = mockedExec.mock.calls.map((c) => c[1]);
        const lazyErrors = errSpy.mock.calls.map((c) => String(c[0]));

        expect(lazyExecArgs).toEqual(eagerExecArgs);
        expect(lazyErrors).toEqual(eagerErrors);
        expect(lazyErrors.some((msg) => msg.includes('No e2e config found'))).toBe(true);
        expect(lazyErrors.some((msg) => msg.includes("unknown command 'test'"))).toBe(false);

        // 3. Sibling e2e action override is also respected under lazy test --all
        mockedExec.mockReset().mockImplementation(() => Buffer.from(''));
        process.exitCode = undefined;
        const e2eStub = vi.fn();
        const lazyWithStub = createCli().exitOverride();
        findCommand(lazyWithStub, 'e2e')?.action(e2eStub);
        await lazyWithStub.parseAsync(['node', 'plumbus', 'test', '--all']);
        expect(mockedExec).toHaveBeenCalledTimes(1);
        expect(e2eStub).toHaveBeenCalledTimes(1);
      } finally {
        process.exitCode = originalExitCode;
        vi.unstubAllEnvs();
        cwdSpy.mockRestore();
        logSpy.mockRestore();
        errSpy.mockRestore();
        rmSync(emptyDir, { recursive: true, force: true });
      }
    });

    it('does not trigger e2e for `plumbus test -- --all` (eager vs lazy parity)', async () => {
      const { registerTestCommand, registerE2ECommand } = await import('../commands/index.js');
      const mockedExec = vi.mocked(execFileSync);
      const originalExitCode = process.exitCode;
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      try {
        // Eager
        mockedExec.mockReset().mockImplementation(() => Buffer.from(''));
        const eagerE2E = vi.fn();
        const eager = new Command().name('plumbus').exitOverride();
        registerTestCommand(eager);
        registerE2ECommand(eager);
        findCommand(eager, 'e2e')?.action(eagerE2E);
        await eager.parseAsync(['node', 'plumbus', 'test', '--', '--all']);
        const eagerExecArgs = mockedExec.mock.calls.map((c) => c[1]);

        // Lazy
        mockedExec.mockReset().mockImplementation(() => Buffer.from(''));
        const lazyE2E = vi.fn();
        const lazy = createCli().exitOverride();
        findCommand(lazy, 'e2e')?.action(lazyE2E);
        await lazy.parseAsync(['node', 'plumbus', 'test', '--', '--all']);
        const lazyExecArgs = mockedExec.mock.calls.map((c) => c[1]);

        expect(eagerE2E).not.toHaveBeenCalled();
        expect(lazyE2E).not.toHaveBeenCalled();
        expect(lazyExecArgs).toEqual(eagerExecArgs);
        expect(mockedExec).toHaveBeenCalledTimes(1);
      } finally {
        process.exitCode = originalExitCode;
        logSpy.mockRestore();
        errSpy.mockRestore();
      }
    });

    it('forwards `--json` and `--help` after `--` to `plumbus run report` without consuming them (eager vs lazy parity)', async () => {
      const { registerRunCommand } = await import('../commands/index.js');
      const projectDir = mkdtempSync(join(tmpdir(), 'plumbus-run-passthrough-'));
      const commandsDir = join(projectDir, 'app', 'commands');
      mkdirSync(commandsDir, { recursive: true });
      writeFileSync(
        join(commandsDir, 'report.js'),
        'export default async function ({ args }) { globalThis.__plumbusRunCapturedArgs = args; }\n',
        'utf-8',
      );

      const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(projectDir);
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const g = globalThis as Record<string, unknown>;

      try {
        for (const forwardedFlag of ['--json', '--help']) {
          // Eager
          g.__plumbusRunCapturedArgs = undefined;
          logSpy.mockClear();
          const eager = new Command().name('plumbus').exitOverride();
          registerRunCommand(eager);
          await eager.parseAsync(['node', 'plumbus', 'run', 'report', '--', forwardedFlag]);
          const eagerCaptured = g.__plumbusRunCapturedArgs;
          const eagerLogs = logSpy.mock.calls.map((c) => String(c[0]));

          // Lazy
          g.__plumbusRunCapturedArgs = undefined;
          logSpy.mockClear();
          const lazy = createCli().exitOverride();
          await lazy.parseAsync(['node', 'plumbus', 'run', 'report', '--', forwardedFlag]);
          const lazyCaptured = g.__plumbusRunCapturedArgs;
          const lazyLogs = logSpy.mock.calls.map((c) => String(c[0]));

          expect(lazyCaptured).toEqual(['report', forwardedFlag]);
          expect(lazyCaptured).toEqual(eagerCaptured);
          // Human-readable info/success logs confirm --json was NOT consumed by the framework
          // and --help did NOT short-circuit to run command help.
          expect(lazyLogs.some((line) => line.includes('Command completed: report.js'))).toBe(true);
          expect(lazyLogs).toEqual(eagerLogs);
        }
      } finally {
        delete g.__plumbusRunCapturedArgs;
        cwdSpy.mockRestore();
        logSpy.mockRestore();
        errSpy.mockRestore();
        rmSync(projectDir, { recursive: true, force: true });
      }
    });
  });
});
