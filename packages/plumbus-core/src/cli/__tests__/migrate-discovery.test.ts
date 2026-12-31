import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Command } from 'commander';
import { generateMigration, pushSchema } from 'drizzle-kit/api';
import postgres from 'postgres';
import { describe, expect, it, vi } from 'vitest';
import { registerMigrateCommand } from '../commands/migrate.js';

vi.mock('../../config/app-config.js', () => ({
  loadAppConfig: () => ({ database: { database: 'example' } }),
}));
vi.mock('postgres', () => ({ default: vi.fn(() => ({ end: vi.fn() })) }));
vi.mock('drizzle-orm/postgres-js', () => ({ drizzle: () => ({ execute: async () => [] }) }));
vi.mock('drizzle-kit/api', () => ({
  generateDrizzleJson: vi.fn(),
  generateMigration: vi.fn(),
  pushSchema: vi.fn(),
}));

describe.each(['entities', 'schemas'])('broken app/%s imports', (dir) => {
  it.each([
    'generate',
    'reconcile',
    'push',
  ])('stops migrate %s before computing a diff', async (command) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'plumbus-migrate-'));
    const previous = process.exitCode;
    try {
      fs.mkdirSync(path.join(root, 'app', dir), { recursive: true });
      fs.writeFileSync(
        path.join(root, 'app', dir, 'broken.js'),
        'throw new Error("failed import");',
      );
      fs.mkdirSync(path.join(root, 'drizzle'));
      vi.spyOn(process, 'cwd').mockReturnValue(root);
      vi.spyOn(console, 'log').mockImplementation(() => {});
      vi.spyOn(console, 'error').mockImplementation(() => {});
      process.exitCode = undefined;
      const program = new Command();
      registerMigrateCommand(program);
      const flags = command === 'push' ? ['--create-db'] : [];
      await program.parseAsync(['node', 'plumbus', 'migrate', command, '--json', ...flags]);
      if (command === 'push') expect(postgres).not.toHaveBeenCalled();
      expect(console.log).toHaveBeenCalledWith(expect.stringContaining('module: broken.js'));
      expect(process.exitCode).toBe(1);
      expect(generateMigration).not.toHaveBeenCalled();
      expect(pushSchema).not.toHaveBeenCalled();
      expect(fs.readdirSync(path.join(root, 'drizzle'))).toEqual([]);
    } finally {
      vi.restoreAllMocks();
      vi.clearAllMocks();
      process.exitCode = previous;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
