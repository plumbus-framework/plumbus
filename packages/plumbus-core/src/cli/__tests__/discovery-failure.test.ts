import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PlumbusError } from '../../errors/index.js';
import { discoverRuntimeResources, STRICT_DISCOVERY_ENV } from '../../runtime/bootstrap.js';
import { discoverResources } from '../discover.js';
import {
  DISCOVERY_ERROR_DETAILS_ENV,
  type DiscoveryFailure,
  describeDiscoveryFailure,
  formatDiscoveryFailure,
} from '../discovery-failure.js';

const roots: string[] = [];

function appWith(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'plumbus-discovery-'));
  roots.push(root);
  for (const [file, source] of Object.entries(files)) {
    const target = path.join(root, 'app', file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, source);
  }
  return root;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('describeDiscoveryFailure', () => {
  it('withholds the message of an error the module threw itself', () => {
    const failure = describeDiscoveryFailure('capability', 'a.js', new Error('key sk-123'));
    expect(failure).toMatchObject({ kind: 'capability', file: 'a.js', errorName: 'Error' });
    expect(formatDiscoveryFailure(failure)).not.toContain('sk-123');
  });

  it('withholds a JSON.parse error, which quotes its input', () => {
    let error: unknown;
    try {
      JSON.parse('sk-123');
    } catch (err) {
      error = err;
    }
    const failure = describeDiscoveryFailure('capability', 'a.js', error);
    expect(failure.errorName).toBe('SyntaxError');
    expect(failure.message).toBeUndefined();
  });

  it.each([
    ['TypeError', new TypeError('Invalid key: sk-123')],
    ['ReferenceError', new ReferenceError('sk-123')],
    ['SyntaxError', new SyntaxError('sk-123')],
    ['PlumbusError', new PlumbusError('validation', 'Bad key sk-123', { key: 'sk-123' })],
    ['Error', Object.assign(new Error('x'), { code: 'sk-123' })],
    ['Error', Object.assign(new Error('x\n    at /sk-123:1:1'), { name: 'sk-123' })],
  ])('never repeats what a %s says, whatever its class', (name, error) => {
    const failure = describeDiscoveryFailure('flow', 'a.js', error);
    expect(failure.errorName).toBe(name);
    expect(failure.at).toMatch(/discovery-failure\.test\.ts:\d+:\d+$/);
    expect(JSON.stringify(failure) + formatDiscoveryFailure(failure)).not.toContain('sk-123');
  });

  it('describes a thrown value that is not an error', () => {
    expect(describeDiscoveryFailure('flow', 'a.js', 'sk-123')).toEqual({
      kind: 'flow',
      file: 'a.js',
      errorName: 'string',
    });
  });
});

describe('skipped modules are reported', () => {
  it('reports each skipped module through onLoadError, with the loader error', async () => {
    const root = appWith({
      'capabilities/missing.js': "import './nowhere.js';",
      'schemas/broken.js': 'throw new Error("secret");',
    });
    const failures: DiscoveryFailure[] = [];
    await discoverResources(root, { onLoadError: (failure) => failures.push(failure) });
    const byKind = Object.fromEntries(failures.map((failure) => [failure.kind, failure]));
    expect(byKind.capability).toMatchObject({
      file: 'missing.js',
      errorCode: 'ERR_MODULE_NOT_FOUND',
    });
    expect(byKind.capability?.message).toBeUndefined();
    expect(byKind.schema).toMatchObject({ kind: 'schema', file: 'broken.js', errorName: 'Error' });
    expect(byKind.schema?.at).toContain('broken.js:1');
  });

  it('writes to stderr by default, naming the file and no secret', async () => {
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
    const root = appWith({ 'capabilities/broken.js': 'throw new Error("secret contents");' });
    const resources = await discoverResources(root);
    expect(resources.capabilities).toEqual([]);
    expect(stderr).toHaveBeenCalledOnce();
    expect(stderr.mock.calls[0]?.[0]).toContain('broken.js');
    expect(stderr.mock.calls[0]?.[0]).not.toContain('secret contents');
  });
});

it('does not repeat a secret from a module specifier, unless details are asked for', async () => {
  const root = appWith({ 'capabilities/a.js': "await import('./private-key-sk-123.js');" });
  const report = async () => {
    const failures: DiscoveryFailure[] = [];
    await discoverResources(root, { onLoadError: (failure) => failures.push(failure) });
    return failures.map(formatDiscoveryFailure).join();
  };
  expect(await report()).toContain('ERR_MODULE_NOT_FOUND');
  expect(await report()).not.toContain('sk-123');
  vi.stubEnv(DISCOVERY_ERROR_DETAILS_ENV, 'true');
  expect(await report()).toContain('sk-123');
});

it('leaves a query out of the position it reports', async () => {
  const root = appWith({
    'config.mjs': 'throw new Error("x");',
    'capabilities/a.js': "import '../config.mjs?token=sk-123:4#sk-123';",
  });
  const failures: DiscoveryFailure[] = [];
  await discoverResources(root, { onLoadError: (failure) => failures.push(failure) });
  expect(failures[0]?.at).toMatch(/app\/config\.mjs:1:7$/);
  expect(JSON.stringify(failures)).not.toContain('sk-123');
});

describe('PLUMBUS_STRICT_DISCOVERY', () => {
  it.each([
    'capabilities',
    'entities',
    'flows',
    'events',
    'prompts',
    'translations',
    'schemas',
  ])('covers app/%s', async (directory) => {
    vi.spyOn(process, 'cwd').mockReturnValue(
      appWith({ [`${directory}/broken.js`]: 'throw new Error("secret contents");' }),
    );
    vi.stubEnv(STRICT_DISCOVERY_ENV, '');
    await expect(discoverRuntimeResources()).rejects.toThrow(/Unable to load .*broken\.js/);
  });

  it('fails the runtime commands on a module that cannot load', async () => {
    vi.spyOn(process, 'cwd').mockReturnValue(
      appWith({ 'capabilities/broken.js': 'throw new Error("secret contents");' }),
    );
    vi.stubEnv(STRICT_DISCOVERY_ENV, '');
    await expect(discoverRuntimeResources()).rejects.toThrow(
      'Unable to load capability module: broken.js',
    );
  });

  it('skips and reports when set to false', async () => {
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(process, 'cwd').mockReturnValue(
      appWith({ 'capabilities/broken.js': 'throw new Error("secret contents");' }),
    );
    vi.stubEnv(STRICT_DISCOVERY_ENV, 'false');
    await expect(discoverRuntimeResources()).resolves.toMatchObject({ capabilities: [] });
    expect(stderr).toHaveBeenCalledOnce();
  });
});
