import { Command } from 'commander';
import { describe, expect, it } from 'vitest';
import { registerUpgradeCommand } from '../commands/upgrade.js';

describe('plumbus upgrade', () => {
  it('registers the upgrade command on a Commander program', () => {
    const program = new Command();
    registerUpgradeCommand(program);
    const cmd = program.commands.find((command) => command.name() === 'upgrade');
    expect(cmd).toBeDefined();
    expect(cmd?.description()).toContain('Migrate legacy artifacts');
    const opts = cmd?.options.map((option) => option.long);
    expect(opts).toContain('--dry-run');
  });
});
