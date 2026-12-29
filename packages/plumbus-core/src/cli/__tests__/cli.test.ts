import { createRequire } from 'node:module';
import type { Command } from 'commander';
import { assert, describe, expect, it, vi } from 'vitest';
import { createCli } from '../cli.js';
import { assertInsidePlumbusProject } from '../utils.js';

const require = createRequire(import.meta.url);
const pkg = require('../../../package.json') as { version: string };

vi.mock('../utils.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../utils.js')>();
  return {
    ...original,
    assertInsidePlumbusProject: vi.fn(),
  };
});

function findCommand(program: Command, ...names: string[]) {
  return names.reduce((parent, name) => {
    const command = parent.commands.find((child) => child.name() === name);
    assert.isDefined(command, `Missing CLI command ${names.join(' ')}`);
    return command;
  }, program);
}

describe('CLI', () => {
  it('creates a program with correct name and version', () => {
    const program = createCli();
    expect(program.name()).toBe('plumbus');
    expect(program.version()).toBe(pkg.version);
  });

  it('registers all expected commands', () => {
    const program = createCli();
    const commandNames = program.commands.map((command) => command.name());
    expect(commandNames).toContain('create');
    expect(commandNames).toContain('init');
    expect(commandNames).toContain('capability');
    expect(commandNames).toContain('flow');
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
    expect(findCommand(program, 'flow', 'schedule', 'list')).toBeDefined();
  });

  describe('preAction project guard', () => {
    it.each([
      { path: ['create'], args: ['my-app'], calls: 0 },
      { path: ['doctor'], args: [], calls: 0 },
      { path: ['init'], args: [], calls: 0 },
      { path: ['entity'], args: ['list'], calls: 1 },
      { path: ['generate'], args: [], calls: 1 },
      { path: ['verify'], args: [], calls: 1 },
      { path: ['translation', 'status'], args: [], calls: 1 },
      { path: ['db', 'create'], args: [], calls: 1 },
    ])('checks the project $calls times for $path', async ({ path, args, calls }) => {
      vi.mocked(assertInsidePlumbusProject).mockClear();
      const program = createCli().exitOverride();
      findCommand(program, ...path).action(() => {});
      await program.parseAsync(['node', 'plumbus', ...path, ...args]);
      expect(assertInsidePlumbusProject).toHaveBeenCalledTimes(calls);
    });
  });
});
