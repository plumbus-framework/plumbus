import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

// Runs the built module in a plain Node process: vitest's own resolver would load the
// TypeScript helper even without tsx and hide the regression this guards.
const built = fileURLToPath(new URL('../../../dist/discover/discover-voices.js', import.meta.url));

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function appWithJsVoiceUsingTsHelper() {
  const root = await mkdtemp(join(tmpdir(), 'plumbus-voices-'));
  directories.push(root);
  await mkdir(join(root, 'app/voices'), { recursive: true });
  await mkdir(join(root, 'app/shared'), { recursive: true });
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'app', type: 'module' }));
  await writeFile(
    join(root, 'app/shared/helper.ts'),
    `export const voiceName: string = 'interviewer';`,
  );
  await writeFile(
    join(root, 'app/voices/interviewer.js'),
    `import { voiceName } from '../shared/helper.js';\nexport const interviewer = { kind: 'voice', name: voiceName };`,
  );
  return root;
}

function discoveredNames(appRoot: string, nodeVersion = process.versions.node): string[] {
  const script = `Object.defineProperty(process.versions, 'node', { value: ${JSON.stringify(nodeVersion)} });
const { discoverVoices } = await import(${JSON.stringify(pathToFileURL(built).href)});
const voices = await discoverVoices({ appRoot: ${JSON.stringify(appRoot)} });
process.stdout.write(JSON.stringify(voices.map((voice) => voice.name)));`;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    cwd: appRoot,
  });
  return JSON.parse(out) as string[];
}

// Older Node releases, where voice never registered tsx and Node loads the voices itself.
const [major = 0, minor = 0, patch = 0] = process.versions.node.split('.').map(Number);
const olderNode =
  (major === 22 && (minor < 22 || (minor === 22 && patch < 3))) ||
  (major === 24 && (minor < 11 || (minor === 11 && patch < 1)));
const nodeLoadsTypeScript = Boolean((process.features as { typescript?: unknown }).typescript);
const itWithTsx = it.skipIf(olderNode);

describe('discoverVoices outside compiled mode', () => {
  itWithTsx('loads a .js voice that imports a TypeScript helper, as voice 0.6.0 did', async () => {
    expect(discoveredNames(await appWithJsVoiceUsingTsHelper())).toEqual(['interviewer']);
  });

  it('skips tsx for plain .js voices and loads many voices concurrently in deterministic sorted order', async () => {
    const root = await mkdtemp(join(tmpdir(), 'plumbus-voices-js-'));
    directories.push(root);
    await mkdir(join(root, 'app/voices'), { recursive: true });
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'app', type: 'module' }));
    const expected = Array.from({ length: 20 }, (_, i) => `v_${String(i).padStart(2, '0')}`);
    for (const name of [...expected].reverse()) {
      await writeFile(
        join(root, `app/voices/${name}.js`),
        `export const voice = { kind: 'voice', name: ${JSON.stringify(name)} };`,
      );
    }

    const loader = `export async function resolve(s, c, n) {
      const r = await n(s, c);
      if (/\\/(tsx|esbuild)\\//.test(r.url)) throw new Error('unexpected tsx load: ' + r.url);
      return r;
    }`;
    const script = `
      import { register } from 'node:module';
      register('data:text/javascript,' + encodeURIComponent(${JSON.stringify(loader)}), import.meta.url);
      const { discoverVoices } = await import(${JSON.stringify(pathToFileURL(built).href)});
      const voices = await discoverVoices({ appRoot: ${JSON.stringify(root)} });
      process.stdout.write(JSON.stringify(voices.map((v) => v.name)));
    `;
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8',
    });
    expect(JSON.parse(out)).toEqual(expected);
  });

  itWithTsx(
    'lazily registers tsx for non-erasable TS (enum) and extensionless relative imports, and skips broken files cleanly',
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'plumbus-voices-enum-'));
      directories.push(root);
      await mkdir(join(root, 'app/voices'), { recursive: true });
      await mkdir(join(root, 'app/shared'), { recursive: true });
      await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'app', type: 'module' }));
      await writeFile(
        join(root, 'app/shared/names.ts'),
        `export enum VoiceKey { Concierge = 'concierge' }`,
      );
      await writeFile(join(root, 'app/voices/a-broken.ts'), `export const broken = ((;`);
      await writeFile(
        join(root, 'app/voices/b-concierge.ts'),
        `import { VoiceKey } from '../shared/names';\nexport const v = { kind: 'voice', name: VoiceKey.Concierge };`,
      );
      expect(discoveredNames(root)).toEqual(['concierge']);
    },
  );

  itWithTsx('resolves tsconfig.json compilerOptions.paths for .ts voices', async () => {
    const root = await mkdtemp(join(tmpdir(), 'plumbus-voices-paths-'));
    directories.push(root);
    await mkdir(join(root, 'app/voices'), { recursive: true });
    await mkdir(join(root, 'app/shared'), { recursive: true });
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'app', type: 'module' }));
    await writeFile(
      join(root, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          baseUrl: '.',
          paths: { '@voice-shared/*': ['./app/shared/*'] },
        },
      }),
    );
    await writeFile(
      join(root, 'app/shared/label.ts'),
      `export const LABEL: string = 'aliased-voice';`,
    );
    await writeFile(
      join(root, 'app/voices/aliased.ts'),
      `import { LABEL } from '@voice-shared/label';\nexport const v = { kind: 'voice', name: LABEL };`,
    );
    expect(discoveredNames(root)).toEqual(['aliased-voice']);
  });

  itWithTsx(
    'evaluates barrel-re-exported voice modules and shared helpers exactly once',
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'plumbus-voices-barrel-'));
      directories.push(root);
      await mkdir(join(root, 'app/voices'), { recursive: true });
      await mkdir(join(root, 'app/shared'), { recursive: true });
      await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'app', type: 'module' }));
      await writeFile(
        join(root, 'app/shared/counter.ts'),
        `globalThis.__voiceHelperEvals = (globalThis.__voiceHelperEvals ?? 0) + 1;
export enum VoiceNames { Support = 'support' }`,
      );
      await writeFile(
        join(root, 'app/voices/support.ts'),
        `import { VoiceNames } from '../shared/counter.js';
globalThis.__voiceFileEvals = (globalThis.__voiceFileEvals ?? 0) + 1;
export const support = { kind: 'voice', name: VoiceNames.Support };`,
      );
      await writeFile(join(root, 'app/voices/index.ts'), `export { support } from './support.js';`);

      const script = `const { discoverVoices } = await import(${JSON.stringify(pathToFileURL(built).href)});
const voices = await discoverVoices({ appRoot: ${JSON.stringify(root)} });
process.stdout.write(JSON.stringify({
  names: voices.map((v) => v.name),
  helperEvals: globalThis.__voiceHelperEvals ?? 0,
  fileEvals: globalThis.__voiceFileEvals ?? 0,
}));`;
      const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
        encoding: 'utf8',
      });
      expect(JSON.parse(out)).toEqual({ names: ['support'], helperEvals: 1, fileEvals: 1 });
    },
  );

  itWithTsx(
    'loads mixed .js -> .js -> .ts chains and deduplicates .js barrel exports once',
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'plumbus-voices-mixed-'));
      directories.push(root);
      await mkdir(join(root, 'app/voices'), { recursive: true });
      await mkdir(join(root, 'app/helpers'), { recursive: true });
      await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'app', type: 'module' }));
      await writeFile(
        join(root, 'app/helpers/leaf.ts'),
        `globalThis.__mixedVoiceLeaf = (globalThis.__mixedVoiceLeaf ?? 0) + 1;\nexport const NAME: string = 'mixed-voice';`,
      );
      await writeFile(join(root, 'app/helpers/bridge.js'), `export { NAME } from './leaf.js';`);
      await writeFile(
        join(root, 'app/voices/concierge.js'),
        `import { NAME } from '../helpers/bridge.js';
globalThis.__mixedVoiceFile = (globalThis.__mixedVoiceFile ?? 0) + 1;
export const concierge = { kind: 'voice', name: NAME };`,
      );
      await writeFile(
        join(root, 'app/voices/index.js'),
        `export { concierge } from './concierge.js';`,
      );

      const script = `const { discoverVoices } = await import(${JSON.stringify(pathToFileURL(built).href)});
const voices = await discoverVoices({ appRoot: ${JSON.stringify(root)} });
process.stdout.write(JSON.stringify({
  names: voices.map((v) => v.name),
  leafEvals: globalThis.__mixedVoiceLeaf ?? 0,
  fileEvals: globalThis.__mixedVoiceFile ?? 0,
}));`;
      const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
        encoding: 'utf8',
      });
      expect(JSON.parse(out)).toEqual({ names: ['mixed-voice'], leafEvals: 1, fileEvals: 1 });
    },
  );

  it.skipIf(olderNode && !nodeLoadsTypeScript)(
    'discovers TypeScript voices in apps without package.json type=module',
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'plumbus-voices-typeless-'));
      directories.push(root);
      await mkdir(join(root, 'app/voices'), { recursive: true });
      await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'typeless-app' }));
      await writeFile(
        join(root, 'app/voices/typeless.ts'),
        `const name: string = 'typeless-voice';\nexport const voice = { kind: 'voice', name };`,
      );
      expect(discoveredNames(root)).toEqual(['typeless-voice']);
    },
  );

  itWithTsx(
    'keeps CommonJS voices working without type=module, before and after core discovery',
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'plumbus-voices-typeless-cjs-'));
      directories.push(root);
      await mkdir(join(root, 'app/voices'), { recursive: true });
      await mkdir(join(root, 'app/capabilities'), { recursive: true });
      await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'typeless-voice-app' }));
      const source = (kind: string, rest = '') =>
        `const { basename } = require('node:path');
export const item = { kind: '${kind}', name: '${kind}-' + basename(__dirname) as string${rest} };`;
      await writeFile(join(root, 'app/voices/a.ts'), source('voice'));
      await writeFile(
        join(root, 'app/capabilities/a.ts'),
        source('query', ", domain: 'd', handler: async () => ({}), effects: {}"),
      );
      const discover = fileURLToPath(
        new URL('../../../node_modules/@plumbus/core/dist/cli/discover.js', import.meta.url),
      );
      const run = (order: string) => {
        const script = `const { discoverVoices } = await import(${JSON.stringify(pathToFileURL(built).href)});
const { discoverResources } = await import(${JSON.stringify(pathToFileURL(discover).href)});
const root = ${JSON.stringify(root)};
const voices = async () => (await discoverVoices({ appRoot: root })).map((v) => v.name);
const caps = async () => (await discoverResources(root)).capabilities.map((c) => c.name);
process.stdout.write(JSON.stringify((${order}).flat().sort()));`;
        return JSON.parse(
          execFileSync(process.execPath, ['--input-type=module', '-e', script], {
            encoding: 'utf8',
          }),
        ) as string[];
      };
      const both = ['query-capabilities', 'voice-voices'];
      expect(run('[await voices(), await caps()]')).toEqual(both);
      expect(run('[await caps(), await voices()]')).toEqual(both);
      expect(run('await Promise.all([voices(), caps()])')).toEqual(both);
    },
  );

  itWithTsx(
    'loads voices, capabilities and a second app at the same time, then unregisters tsx',
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'plumbus-voices-release-'));
      directories.push(root);
      await mkdir(join(root, 'app/voices'), { recursive: true });
      await mkdir(join(root, 'app/capabilities'), { recursive: true });
      await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'app', type: 'module' }));
      // An enum in an extensionless import loads only while tsx is registered.
      await writeFile(join(root, 'app/names.ts'), `export enum Names { Item = 'item' }`);
      const source = (kind: string, rest = '') =>
        `import { Names } from '../names';\nexport const item = { kind: '${kind}', name: Names.Item${rest} };`;
      await writeFile(join(root, 'app/voices/a.ts'), source('voice'));
      await writeFile(
        join(root, 'app/capabilities/a.ts'),
        source('query', ", domain: 'd', handler: async () => ({}), effects: {}"),
      );
      const second = join(root, 'second');
      await mkdir(join(second, 'app/voices'), { recursive: true });
      await writeFile(join(second, 'package.json'), `{ "name": "second", "type": "module" }`);
      await writeFile(join(second, 'app/names.ts'), `export enum Names { Item = 'second' }`);
      await writeFile(join(second, 'app/voices/a.ts'), source('voice'));
      for (const app of [root, second]) await writeFile(join(app, 'tsconfig.json'), '{}');
      // Without a file extension, this import fails unless tsx is still registered.
      await writeFile(join(root, 'late.js'), `import './late-helper';`);
      await writeFile(join(root, 'late-helper.ts'), `export {};`);
      const discover = fileURLToPath(
        new URL('../../../node_modules/@plumbus/core/dist/cli/discover.js', import.meta.url),
      );
      const script = `const { discoverVoices } = await import(${JSON.stringify(pathToFileURL(built).href)});
const { discoverResources } = await import(${JSON.stringify(pathToFileURL(discover).href)});
const root = ${JSON.stringify(root)};
const voices = async (appRoot = root) => (await discoverVoices({ appRoot })).length;
const second = () => voices(${JSON.stringify(second)});
const caps = async () => (await discoverResources(root)).capabilities.length;
const loader = globalThis[Symbol.for('@plumbus/tsx-loader')];
const runs = [];
for (const run of [voices, caps, () => Promise.all([voices(), caps()]), () => Promise.all([caps(), voices()]), () => Promise.all([voices(), second()])]) {
  runs.push([await run()].flat().join() + ':' + (loader.active === null) + ':' + loader.users);
}
runs.push(await import(${JSON.stringify(pathToFileURL(join(root, 'late.js')).href)}).then(() => 'tsx', (error) => error.code));
process.stdout.write(JSON.stringify(runs));`;
      const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
        encoding: 'utf8',
        cwd: tmpdir(),
      });
      expect(JSON.parse(out)).toEqual([
        '1:true:0',
        '1:true:0',
        '1,1:true:0',
        '1,1:true:0',
        '1,1:true:0',
        'ERR_MODULE_NOT_FOUND',
      ]);
    },
  );

  it.skipIf(!nodeLoadsTypeScript)(
    'leaves voices of an app without type=module to Node 24.0–24.11.0, as voice 0.7.0-beta.4 did',
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'plumbus-voices-old-node-'));
      directories.push(root);
      const framework = join(root, 'node_modules/framework');
      await mkdir(framework, { recursive: true });
      await mkdir(join(root, 'app/voices'), { recursive: true });
      await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'app' }));
      // Like `@plumbus/voice`: ESM only, so a voice loaded as CommonJS cannot import it.
      await writeFile(
        join(framework, 'package.json'),
        JSON.stringify({ name: 'framework', type: 'module', exports: { import: './index.js' } }),
      );
      await writeFile(join(framework, 'index.js'), `export const name = 'typed';`);
      await writeFile(
        join(root, 'app/voices/typed.ts'),
        `import { name } from 'framework';\nexport const typed: { kind: string; name: string } = { kind: 'voice', name };`,
      );
      expect(discoveredNames(root, '24.10.0')).toEqual(['typed']);
    },
  );
});
