import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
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

function discoveredNames(appRoot: string): string[] {
  const script = `const { discoverVoices } = await import(${JSON.stringify(pathToFileURL(built).href)});
const voices = await discoverVoices({ appRoot: ${JSON.stringify(appRoot)} });
process.stdout.write(JSON.stringify(voices.map((voice) => voice.name)));`;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
  });
  return JSON.parse(out) as string[];
}

describe('discoverVoices outside compiled mode', () => {
  it('loads a .js voice that imports a TypeScript helper, as voice 0.6.0 did', async () => {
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

  it('lazily registers tsx for non-erasable TS (enum) and extensionless relative imports, and skips broken files cleanly', async () => {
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
  });

  it('resolves tsconfig.json compilerOptions.paths for .ts voices', async () => {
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

  it('evaluates barrel-re-exported voice modules and shared helpers exactly once', async () => {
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
  });

  it('loads mixed .js -> .js -> .ts chains and deduplicates .js barrel exports once', async () => {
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
  });

  it('discovers TypeScript voices in apps without package.json type=module', async () => {
    const root = await mkdtemp(join(tmpdir(), 'plumbus-voices-typeless-'));
    directories.push(root);
    await mkdir(join(root, 'app/voices'), { recursive: true });
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'typeless-app' }));
    await writeFile(
      join(root, 'app/voices/typeless.ts'),
      `const name: string = 'typeless-voice';\nexport const voice = { kind: 'voice', name };`,
    );
    expect(discoveredNames(root)).toEqual(['typeless-voice']);
  });

  it('loads typeless voices importing @plumbus/voice with .js->.ts helpers and evaluates typeless .js barrels once', async () => {
    const root = await mkdtemp(join(tmpdir(), 'plumbus-voices-typeless-sdk-'));
    directories.push(root);
    await mkdir(join(root, 'node_modules/@plumbus'), { recursive: true });
    await mkdir(join(root, 'app/helpers'), { recursive: true });
    await mkdir(join(root, 'app/voices'), { recursive: true });
    const voicePkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
    await symlink(voicePkgRoot, join(root, 'node_modules/@plumbus/voice'));
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'typeless-voice-app' }));
    await writeFile(
      join(root, 'app/helpers/leaf.ts'),
      `globalThis.__typelessVoiceLeaf = (globalThis.__typelessVoiceLeaf ?? 0) + 1;\nexport const LABEL: string = 'typeless_sdk';`,
    );
    await writeFile(join(root, 'app/helpers/bridge.js'), `export { LABEL } from './leaf.js';`);
    await writeFile(
      join(root, 'app/voices/a.ts'),
      `import { defineVoice } from '@plumbus/voice';
import { LABEL } from '../helpers/leaf.js';
export const voiceA = defineVoice({
  name: \`voice_\${LABEL}\`,
  access: { public: true },
  transport: { provider: 'websocket' },
  stt: { provider: 'web-speech' },
  tts: { provider: 'browser-tts' },
  brain: { run: async () => ({ text: 'hi' }) },
});`,
    );
    await writeFile(
      join(root, 'app/voices/b.js'),
      `import { LABEL } from '../helpers/bridge.js';
globalThis.__typelessVoiceJsEvals = (globalThis.__typelessVoiceJsEvals ?? 0) + 1;
export const voiceB = { kind: 'voice', name: \`js_\${LABEL}\` };`,
    );
    await writeFile(join(root, 'app/voices/index.js'), `export { voiceB } from './b.js';`);

    const script = `const { discoverVoices } = await import(${JSON.stringify(pathToFileURL(built).href)});
const voices = await discoverVoices({ appRoot: ${JSON.stringify(root)} });
process.stdout.write(JSON.stringify({
  names: voices.map((v) => v.name),
  leafEvals: globalThis.__typelessVoiceLeaf ?? 0,
  jsEvals: globalThis.__typelessVoiceJsEvals ?? 0,
}));`;
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8',
    });
    expect(JSON.parse(out)).toEqual({
      names: ['voice_typeless_sdk', 'js_typeless_sdk'],
      leafEvals: 1,
      jsEvals: 1,
    });
  });
});
