import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { generateProjectStructure } from '../commands/create.js';
import { translationTemplate, localeFolderTranslationTemplate } from '../templates/resources.js';
import { assertPathSegment, assertScaffoldName } from '../scaffold-validation.js';
import { writeGeneratedFiles, writeScaffoldFiles } from '../scaffold-write.js';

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

  it('rejects leaf symlinks even when symlink target has byte-identical content or is dangling', () => {
    const root = temp();
    const outside = temp();
    const outsideFile = path.join(outside, 'same.ts');
    fs.writeFileSync(outsideFile, 'export const same = 1;\n', 'utf8');
    fs.symlinkSync(outsideFile, path.join(root, 'unchanged-link.ts'));
    fs.symlinkSync(path.join(outside, 'does-not-exist.ts'), path.join(root, 'dangling.ts'));

    expect(() =>
      writeGeneratedFiles(root, [
        { path: 'unchanged-link.ts', content: 'export const same = 1;\n' },
      ]),
    ).toThrow('symlinks');
    expect(() =>
      writeGeneratedFiles(root, [{ path: 'dangling.ts', content: 'new content' }]),
    ).toThrow('symlinks');
  });

  it('skips byte-identical writes to preserve mtime while applying partial updates', () => {
    const root = temp();
    const unchangedPath = path.join(root, 'lib', 'same.ts');
    const modifiedPath = path.join(root, 'lib', 'changed.ts');
    const createdPath = path.join(root, 'lib', 'added.ts');

    writeGeneratedFiles(root, [
      { path: 'lib/same.ts', content: 'export const a = 1;\n' },
      { path: 'lib/changed.ts', content: 'export const b = 1;\n' },
    ]);

    const past = new Date('2020-01-01T00:00:00Z');
    fs.utimesSync(unchangedPath, past, past);
    fs.utimesSync(modifiedPath, past, past);

    const written = writeGeneratedFiles(root, [
      { path: 'lib/same.ts', content: 'export const a = 1;\n' },
      { path: 'lib/changed.ts', content: 'export const b = 2;\n' },
      { path: 'lib/added.ts', content: 'export const c = 3;\n' },
    ]);

    expect(written).toHaveLength(3);
    expect(fs.statSync(unchangedPath).mtimeMs).toBe(past.getTime());
    expect(fs.statSync(modifiedPath).mtimeMs).toBeGreaterThan(past.getTime());
    expect(fs.readFileSync(modifiedPath, 'utf8')).toBe('export const b = 2;\n');
    expect(fs.readFileSync(createdPath, 'utf8')).toBe('export const c = 3;\n');
  });

  it('handles empty files and overwrites non-UTF8 bytes of identical byte length', () => {
    const root = temp();
    const emptyPath = path.join(root, 'empty.ts');
    const binaryPath = path.join(root, 'corrupt.ts');

    // Empty file: create, backdate mtime, rewrite identical empty -> mtime preserved
    writeGeneratedFiles(root, [{ path: 'empty.ts', content: '' }]);
    const past = new Date('2020-01-01T00:00:00Z');
    fs.utimesSync(emptyPath, past, past);
    writeGeneratedFiles(root, [{ path: 'empty.ts', content: '' }]);
    expect(fs.statSync(emptyPath).mtimeMs).toBe(past.getTime());
    expect(fs.readFileSync(emptyPath)).toEqual(Buffer.alloc(0));

    // Empty -> non-empty updates the file
    writeGeneratedFiles(root, [{ path: 'empty.ts', content: 'x' }]);
    expect(fs.readFileSync(emptyPath, 'utf8')).toBe('x');

    // Non-UTF8 bytes of exact same byte length as UTF-8 target must be overwritten
    const nonUtf8 = Buffer.from([0xff, 0xfe, 0x00]);
    fs.writeFileSync(binaryPath, nonUtf8);
    writeGeneratedFiles(root, [{ path: 'corrupt.ts', content: 'abc' }]);
    expect(fs.readFileSync(binaryPath)).toEqual(Buffer.from('abc', 'utf8'));
  });

  it('validates path segments and scaffold names with hoisted regexes', () => {
    expect(() => assertPathSegment('billing')).not.toThrow();
    expect(() => assertPathSegment('v1.2-beta_0')).not.toThrow();
    for (const bad of ['', '..', 'a..b', '.hidden', '-dash', 'a/b', 'a\\b', 'a\0b', null as any]) {
      expect(() => assertPathSegment(bad)).toThrow('Invalid generated path segment');
    }

    expect(() => assertScaffoldName('billing-service_v2')).not.toThrow();
    expect(() => assertScaffoldName('My App 1')).not.toThrow();
    for (const bad of ['', '1starts-with-num', 'bad/name', 'bad..name', 'trailing-', null as any]) {
      expect(() => assertScaffoldName(bad)).toThrow('Invalid scaffold name');
    }
  });
});
