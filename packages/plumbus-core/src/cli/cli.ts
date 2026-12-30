// ── CLI Entry Point ──
// Main `plumbus` command with subcommands

import { createRequire } from 'node:module';
import { Command } from 'commander';
import { preloadBeforeAppFiles } from '../runtime/ts-loader.js';
import { registerLazyCommands } from './lazy-commands.js';
import { assertInsidePlumbusProject, commandRequiresProject } from './utils.js';

function getVersion(): string {
  try {
    const require = createRequire(import.meta.url);
    const pkg = require('../../package.json') as { version: string };
    return pkg.version;
  } catch {
    return 'unknown';
  }
}

export function createCli(): Command {
  preloadBeforeAppFiles(() => import('../index.js'));
  const program = new Command();

  program
    .name('plumbus')
    .description('Plumbus Framework CLI — AI-native, contract-driven TypeScript applications')
    .version(getVersion());

  // Guard: ensure most commands run inside a Plumbus project
  program.hook('preAction', (_thisCommand, actionCommand) => {
    // Walk up to the direct child of the program to get the top-level subcommand
    let cmd = actionCommand;
    while (cmd.parent?.parent) {
      cmd = cmd.parent;
    }
    if (commandRequiresProject(cmd.name())) {
      assertInsidePlumbusProject();
    }
  });

  registerLazyCommands(program);

  return program;
}
