import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { CapabilityContract } from '../../types/capability.js';
import { generateProjectStructure } from '../commands/create.js';
import { generateAll } from '../commands/generate.js';
import { assertNoSymlinkPath } from '../scaffold-validation.js';
import { translationTemplate, localeFolderTranslationTemplate } from '../templates/resources.js';
import { writeGeneratedFiles, writeScaffoldFiles } from '../scaffold-write.js';
import { writeFile } from '../utils.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
function temp() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'plumbus-security-'));
  roots.push(root);
  return root;
}

describe('scaffold security', () => {
  it.each([
    '../escape',
    'x";import("evil")',
    'x\nINJECT=1',
    'x/evil',
    'x\\evil',
  ])('rejects unsafe names and flags: %s', (payload) => {
    for (const monorepo of [false, true]) {
      expect(() => generateProjectStructure(payload, { monorepo })).toThrow('Invalid scaffold');
      for (const flag of ['auth', 'ai', 'compliance'])
        expect(() => generateProjectStructure('safe', { [flag]: payload, monorepo })).toThrow(
          'Invalid scaffold',
        );
    }
    expect(() => translationTemplate(payload)).toThrow('Invalid scaffold');
    expect(() => localeFolderTranslationTemplate(payload)).toThrow('Invalid scaffold');
  });
  it.each([
    '../escape.txt',
    '/tmp/escape.txt',
    'C:\\escape.txt',
    '..\\escape.txt',
  ])('contains generated paths: %s', (file) => {
    const root = temp();
    expect(() => writeGeneratedFiles(root, [{ path: file, content: 'bad' }])).toThrow(
      'within its output',
    );
  });
  it('rejects symlinks and preserves existing scaffolds while writing safe files', () => {
    const root = temp();
    const outside = temp();
    fs.symlinkSync(outside, path.join(root, 'link'));
    expect(() => writeGeneratedFiles(root, [{ path: 'link/escape', content: 'bad' }])).toThrow(
      'symlinks',
    );
    expect(fs.readdirSync(outside)).toEqual([]);
    writeScaffoldFiles(root, [{ path: 'safe/file.ts', content: 'first' }]);
    expect(
      writeScaffoldFiles(root, [{ path: 'safe/file.ts', content: 'second' }]).skipped,
    ).toHaveLength(1);
    expect(fs.readFileSync(path.join(root, 'safe/file.ts'), 'utf8')).toBe('first');
  });

  it('rejects symlinked target files and symlinked subdirectories during generateAll() even with verifiedDirs caching', () => {
    const makeMcpCap = (domain: string, name: string): CapabilityContract => ({
      name,
      kind: 'query',
      domain,
      description: `${domain}.${name}`,
      input: z.object({ id: z.string() }),
      output: z.object({ ok: z.boolean() }),
      access: { roles: ['admin'] },
      effects: { data: [], events: [], external: [], ai: false },
      exposeAs: ['mcp'],
      mcp: { name: `${domain}_${name}`, description: 'Tool' },
      handler: async () => ({ ok: true }),
    });

    // 1. Symlinked target file inside a legitimate directory
    const root1 = temp();
    const outside1 = temp();
    const outsideTarget = path.join(outside1, 'pwned.md');
    fs.writeFileSync(outsideTarget, 'original');
    fs.mkdirSync(path.join(root1, 'skills', 'billing'), { recursive: true });
    fs.symlinkSync(outsideTarget, path.join(root1, 'skills', 'billing', 'second-op.md'));

    expect(() =>
      generateAll([makeMcpCap('billing', 'firstOp'), makeMcpCap('billing', 'secondOp')], root1),
    ).toThrow('symlinks');
    expect(fs.readFileSync(outsideTarget, 'utf8')).toBe('original');

    // 2. Symlinked domain subdirectory after another domain directory was already cached
    const root2 = temp();
    const outside2 = temp();
    fs.mkdirSync(path.join(root2, 'skills', 'billing'), { recursive: true });
    fs.symlinkSync(outside2, path.join(root2, 'skills', 'evil'));

    expect(() =>
      generateAll([makeMcpCap('billing', 'firstOp'), makeMcpCap('evil', 'escapeOp')], root2),
    ).toThrow('symlinks');
    expect(fs.readdirSync(outside2)).toEqual([]);

    // 3. Symlink introduced BETWEEN two separate generateAll() calls is caught immediately
    const root3 = temp();
    const outside3 = temp();
    generateAll([makeMcpCap('billing', 'firstOp')], root3);
    fs.rmSync(path.join(root3, 'skills', 'billing'), { recursive: true, force: true });
    fs.symlinkSync(outside3, path.join(root3, 'skills', 'billing'));

    expect(() => generateAll([makeMcpCap('billing', 'firstOp')], root3)).toThrow('symlinks');
    expect(fs.readdirSync(outside3)).toEqual([]);
  });

  it('rejects symlinked targets in writeFile even when parent directory is in verifiedDirs', () => {
    const root = temp();
    const outside = temp();
    const targetFile = path.join(outside, 'secret.txt');
    fs.writeFileSync(targetFile, 'keep');

    const verifiedDirs = new Set<string>();
    writeFile(path.join(root, 'nested', 'safe.txt'), 'ok', { verifiedDirs });
    expect(verifiedDirs.has(path.join(root, 'nested'))).toBe(true);

    const linkPath = path.join(root, 'nested', 'link.txt');
    fs.symlinkSync(targetFile, linkPath);

    expect(() => assertNoSymlinkPath(linkPath, verifiedDirs)).toThrow('symlinks');
    expect(() => writeFile(linkPath, 'evil', { verifiedDirs })).toThrow('symlinks');
    expect(fs.readFileSync(targetFile, 'utf8')).toBe('keep');
  });
});
