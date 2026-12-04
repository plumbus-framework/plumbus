import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as testing from '../index.js';
import * as light from '../light.js';

const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = join(here, '..', '..', '..');

/** Every module `entry` reaches by a relative import or re-export, itself included. */
function reachable(entry: string, seen = new Set<string>()): Set<string> {
  if (seen.has(entry)) return seen;
  seen.add(entry);
  const source = readFileSync(entry, 'utf8');
  for (const match of source.matchAll(
    /\bfrom\s+'(\.{1,2}\/[^']+)'|\bimport\s+'(\.{1,2}\/[^']+)'|\bimport\(\s*'(\.{1,2}\/[^']+)'\s*\)/g,
  )) {
    const specifier = match[1] ?? match[2] ?? match[3] ?? '';
    reachable(resolve(dirname(entry), specifier.replace(/\.js$/, '.ts')), seen);
  }
  return seen;
}

/** The packages `files` import (bare specifiers), type-only imports left out. */
function packagesOf(files: Iterable<string>): string[] {
  const found = new Set<string>();
  for (const file of files) {
    for (const match of readFileSync(file, 'utf8').matchAll(
      /^(?:import|export)\s+(?!type\b)[^;]*?\bfrom\s+'([^'.][^']*)'/gm,
    )) {
      if (match[1]) found.add(match[1]);
    }
  }
  return [...found].sort();
}

describe('@plumbus/core/testing/light', () => {
  it('exports Vitest’s API as the full testing entry does, and the default read ceiling setter', () => {
    expect(Object.keys(light).sort()).toEqual([
      'afterAll',
      'afterEach',
      'beforeAll',
      'beforeEach',
      'describe',
      'expect',
      'it',
      'setDefaultReadCeiling',
      'vi',
    ]);
    const {
      afterAll,
      afterEach,
      beforeAll,
      beforeEach,
      describe: suite,
      expect: assert,
      it: test,
      vi,
    } = light;
    expect([afterAll, afterEach, beforeAll, beforeEach, suite, assert, test, vi]).toEqual([
      testing.afterAll,
      testing.afterEach,
      testing.beforeAll,
      testing.beforeEach,
      testing.describe,
      testing.expect,
      testing.it,
      testing.vi,
    ]);
    expect(vi).toBe(testing.vi);
    expect(test).toBe(testing.it);
  });

  it('reaches no module of the framework but the default read ceiling, and no package but Vitest', () => {
    const files = reachable(join(here, '..', 'light.ts'));
    expect(
      [...files].map((file) => file.slice(join(packageRoot, 'src').length + 1)).sort(),
    ).toEqual(['data/default-read-ceiling.ts', 'testing/light.ts']);
    expect(packagesOf(files)).toEqual(['vitest']);
  });

  it('is published as its own entry point', () => {
    const manifest = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')) as {
      exports: Record<string, unknown>;
    };
    expect(manifest.exports['./testing/light']).toEqual({
      types: './dist/testing/light.d.ts',
      import: './dist/testing/light.js',
    });
  });

  // The built package, when there is one: the setting made through the light entry before the data
  // layer is loaded is the default policy's once it is, and the data layer was not loaded to say it.
  it.skipIf(!existsSync(join(packageRoot, 'dist', 'testing', 'light.js')))(
    'sets the default read ceiling without loading the data layer (built package)',
    () => {
      const script = `
      const { setDefaultReadCeiling } = await import('./dist/data/default-read-ceiling.js');
      setDefaultReadCeiling({ maxRows: 12, mode: 'error' });
      const { defaultReadCeilingPolicy } = await import('./dist/data/read-ceiling.js');
      const policy = defaultReadCeilingPolicy();
      const first = [policy.maxRows, policy.mode];
      setDefaultReadCeiling({ maxRows: 9 });
      console.log(JSON.stringify({ first, maxRows: policy.maxRows, mode: policy.mode }));
    `;
      const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
        cwd: packageRoot,
        encoding: 'utf8',
      });
      expect(result.stderr).toBe('');
      expect(JSON.parse(result.stdout)).toEqual({ first: [12, 'error'], maxRows: 9, mode: 'warn' });
    },
  );
});
