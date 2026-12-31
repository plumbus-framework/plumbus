import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createCli } from '../cli.js';

describe('plumbus browser-extension command', () => {
  it('registers browser-extension subcommand with scaffold', () => {
    const program = createCli();
    const be = program.commands.find((c) => c.name() === 'browser-extension');
    expect(be).toBeDefined();
    const scaffold = be?.commands.find((c) => c.name() === 'scaffold');
    expect(scaffold).toBeDefined();
  });

  it('caches the client with its auth helper and preserves an existing shell on regeneration', async () => {
    const root = mkdtempSync(join(tmpdir(), 'plumbus-extension-cli-'));
    const plugin = (name: string, source: string) => {
      const dir = join(root, 'node_modules/@plumbus', name, 'dist');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ type: 'module' }));
      writeFileSync(join(dir, 'index.js'), source);
    };
    try {
      vi.spyOn(process, 'cwd').mockReturnValue(root);
      vi.spyOn(console, 'log').mockImplementation(() => {});
      writeFileSync(
        join(root, 'package.json'),
        JSON.stringify({ name: 'sample', dependencies: { '@plumbus/core': '*' } }),
      );
      plugin(
        'ui',
        `export const generateClientModule = (_, __, config) => 'import "' + config.authModuleImport + '";';`,
      );
      plugin(
        'browser-extension',
        `
        export const assertValidAppName = () => {};
        export const selectSampleCapability = () => ({ mode: 'none' });
        export const generateBrowserExtensionScaffold = () => [
          { path: 'src/client/auth.ts', content: '// default' },
          { path: 'src/auth-store.ts', content: '// worker only' },
        ];
      `,
      );
      const scaffold = () =>
        createCli().parseAsync(
          ['browser-extension', 'scaffold', '--api-base-url', 'https://api.example.com'],
          { from: 'user' },
        );
      await scaffold();
      const auth = join(root, 'extension/src/client/auth.ts');
      expect(readFileSync(auth, 'utf8')).toBe('// default');
      writeFileSync(auth, '// customized');
      await scaffold();
      expect(readFileSync(auth, 'utf8')).toBe('// customized');
      const cache = join(root, '.plumbus/generated/browser-extension/src/client');
      expect(readFileSync(join(cache, 'api.ts'), 'utf8')).toContain('import "./auth.js"');
      expect(readFileSync(join(cache, 'auth.ts'), 'utf8')).toBe('// default');
    } finally {
      vi.restoreAllMocks();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
