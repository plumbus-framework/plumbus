import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  hasNativeTypeStripping,
  hasTsconfigPaths,
  isNodeWithoutReleasedTsx,
  shouldFallbackToTsx,
} from '../../runtime/ts-loader.js';

const builtDiscover = fileURLToPath(new URL('../../../dist/cli/discover.js', import.meta.url));
const builtLoadExt = fileURLToPath(
  new URL('../../../dist/runtime/load-extensions.js', import.meta.url),
);
const builtAppConfig = fileURLToPath(
  new URL('../../../dist/config/app-config.js', import.meta.url),
);
const builtLoadExtensions = fileURLToPath(
  new URL('../../../dist/runtime/load-extensions.js', import.meta.url),
);
const builtTsLoader = fileURLToPath(new URL('../../../dist/runtime/ts-loader.js', import.meta.url));

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function createAppRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'plumbus-ts-loader-'));
  directories.push(root);
  await mkdir(join(root, 'app/capabilities'), { recursive: true });
  await mkdir(join(root, 'config'), { recursive: true });
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'test-app', type: 'module' }));
  return root;
}

function runSubprocess<T>(script: string, cwd?: string): T {
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    timeout: 20_000,
    ...(cwd !== undefined ? { cwd } : {}),
  });
  return JSON.parse(out) as T;
}

// Needs tsx, which core never registered on older Node releases.
const itWithTsx = it.skipIf(isNodeWithoutReleasedTsx());
const itLoadsTypeScript = it.skipIf(isNodeWithoutReleasedTsx() && !hasNativeTypeStripping());

describe('lazy tsx loader & discovery compatibility', () => {
  it('classifies recoverable TS/resolution errors vs runtime errors', () => {
    expect(shouldFallbackToTsx(new SyntaxError('Unexpected token'))).toBe(false);
    const modNotFound = Object.assign(new Error('not found'), { code: 'ERR_MODULE_NOT_FOUND' });
    expect(shouldFallbackToTsx(modNotFound)).toBe(true);
    const stripping = Object.assign(new Error('strip'), {
      code: 'ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING',
    });
    expect(shouldFallbackToTsx(stripping)).toBe(true);
    expect(shouldFallbackToTsx(new Error('ordinary runtime failure'))).toBe(false);
    expect(shouldFallbackToTsx(new TypeError('cannot read property'))).toBe(false);
  });

  it('detects tsconfig compilerOptions.paths including JSONC comments and relative extends', async () => {
    const root = await createAppRoot();
    expect(hasTsconfigPaths(root)).toBe(false);

    await writeFile(
      join(root, 'tsconfig.base.json'),
      `{
        // JSONC comment
        "compilerOptions": {
          "paths": { "@shared/*": ["./app/shared/*"] },
        }
      }`,
    );
    await writeFile(
      join(root, 'tsconfig.json'),
      `{ "extends": "./tsconfig.base.json", "compilerOptions": {} }`,
    );
    expect(hasTsconfigPaths(root)).toBe(true);
  });

  itWithTsx(
    'loads .js-only apps that use extensionless, directory, path alias and plain JSON imports',
    async () => {
      const root = await createAppRoot();
      await mkdir(join(root, 'lib/dir'), { recursive: true });
      await writeFile(join(root, 'lib/prefix.js'), `export const prefix = 'js-only';`);
      await writeFile(join(root, 'lib/dir/index.js'), `export const kind = 'query';`);
      await writeFile(join(root, 'lib/names.json'), `{ "ping": "ping" }`);
      await writeFile(
        join(root, 'tsconfig.json'),
        `{ "compilerOptions": { "baseUrl": ".", "paths": { "@lib/*": ["lib/*"] } } }`,
      );
      await writeFile(
        join(root, 'config/app.config.js'),
        `import { prefix } from '../lib/prefix';\nexport const config = { queue: { prefix } };`,
      );
      await writeFile(
        join(root, 'app/server.js'),
        `export const enableStrictStructuredOutputs = true;`,
      );
      await writeFile(
        join(root, 'app/capabilities/ping.js'),
        `import { kind } from '../../lib/dir';\nimport names from '@lib/names.json';\nexport const ping = { name: names.ping, kind, domain: 'sys', handler: async () => ({}), effects: { data: [], events: [], external: [], ai: false } };`,
      );

      const result = runSubprocess<{
        prefix: string;
        caps: string[];
        strict: boolean;
        tsxRegistered: boolean;
      }>(
        `
      const { loadAppConfig } = await import(${JSON.stringify(pathToFileURL(builtAppConfig).href)});
      const { discoverResources } = await import(${JSON.stringify(pathToFileURL(builtDiscover).href)});
      const { loadServerExtensions } = await import(${JSON.stringify(pathToFileURL(builtLoadExt).href)});
      const { isTsxRegistered } = await import(${JSON.stringify(pathToFileURL(builtTsLoader).href)});

      const cfg = await loadAppConfig({ env: {} }, ${JSON.stringify(root)});
      const res = await discoverResources(${JSON.stringify(root)});
      const ext = await loadServerExtensions(${JSON.stringify(root)}, res.decisions);
      process.stdout.write(JSON.stringify({
        prefix: cfg.queue.prefix,
        caps: res.capabilities.map((c) => c.name),
        strict: Boolean(ext.enableStrictStructuredOutputs),
        tsxRegistered: isTsxRegistered(),
      }));
    `,
        root,
      );

      expect(result).toEqual({
        prefix: 'js-only',
        caps: ['ping'],
        strict: true,
        tsxRegistered: false,
      });
    },
  );

  itWithTsx('loads extensionless imports of .js-only apps without a module type', async () => {
    const root = await createAppRoot();
    await writeFile(join(root, 'package.json'), `{ "name": "typeless-js" }`);
    await mkdir(join(root, 'lib'), { recursive: true });
    await writeFile(join(root, 'lib/prefix.js'), `export const prefix = 'typeless-js';`);
    await writeFile(
      join(root, 'config/app.config.js'),
      `import { prefix } from '../lib/prefix';\nexport const config = { queue: { prefix } };`,
    );
    const result = runSubprocess<{ prefix: string }>(`
      const { loadAppConfig } = await import(${JSON.stringify(pathToFileURL(builtAppConfig).href)});
      const cfg = await loadAppConfig({ env: {} }, ${JSON.stringify(root)});
      process.stdout.write(JSON.stringify({ prefix: cfg.queue.prefix }));
    `);
    expect(result).toEqual({ prefix: 'typeless-js' });
  });

  itWithTsx(
    'loads .ts apps and leaves no tsx registered across loadAppConfig, discoverResources, and loadServerExtensions',
    async () => {
      const root = await createAppRoot();
      await mkdir(join(root, 'app/shared'), { recursive: true });
      await writeFile(
        join(root, 'app/shared/cfg-helper.ts'),
        `export const CFG_PREFIX: string = 'upfront-ts';`,
      );
      await writeFile(
        join(root, 'config/app.config.ts'),
        `import { CFG_PREFIX } from '../app/shared/cfg-helper.js';\nexport const config = { queue: { prefix: CFG_PREFIX } };`,
      );
      await writeFile(
        join(root, 'app/server.ts'),
        `const strict: boolean = true;\nexport const enableStrictStructuredOutputs = strict;`,
      );
      await writeFile(
        join(root, 'app/capabilities/ping.ts'),
        `const capName: string = 'pingTs';\nexport const ping = { name: capName, kind: 'query', domain: 'sys', handler: async () => ({}), effects: { data: [], events: [], external: [], ai: false } };`,
      );

      const result = runSubprocess<{
        prefix: string;
        caps: string[];
        strict: boolean;
        tsxRegistered: boolean;
      }>(`
      const { loadAppConfig } = await import(${JSON.stringify(pathToFileURL(builtAppConfig).href)});
      const { discoverResources } = await import(${JSON.stringify(pathToFileURL(builtDiscover).href)});
      const { loadServerExtensions } = await import(${JSON.stringify(pathToFileURL(builtLoadExt).href)});
      const { isTsxRegistered } = await import(${JSON.stringify(pathToFileURL(builtTsLoader).href)});

      const cfg = await loadAppConfig({ env: {} }, ${JSON.stringify(root)});
      const res = await discoverResources(${JSON.stringify(root)});
      const ext = await loadServerExtensions(${JSON.stringify(root)}, res.decisions);
      process.stdout.write(JSON.stringify({
        prefix: cfg.queue.prefix,
        caps: res.capabilities.map((c) => c.name),
        strict: Boolean(ext.enableStrictStructuredOutputs),
        tsxRegistered: isTsxRegistered(),
      }));
    `);

      expect(result).toEqual({
        prefix: 'upfront-ts',
        caps: ['pingTs'],
        strict: true,
        tsxRegistered: false,
      });
    },
  );

  itWithTsx(
    'deduplicates barrel-exported capabilities and shares singleton/enum modules across capabilities and app/server.ts',
    async () => {
      const root = await createAppRoot();
      await mkdir(join(root, 'app/shared'), { recursive: true });
      await writeFile(
        join(root, 'app/shared/state.ts'),
        `globalThis.__plumbusSharedEvals = (globalThis.__plumbusSharedEvals ?? 0) + 1;
export enum OrderDomain { Orders = 'orders' }
export const SHARED_TOKEN = { id: 'singleton' };`,
      );
      await writeFile(
        join(root, 'app/capabilities/list.ts'),
        `import { OrderDomain, SHARED_TOKEN } from '../shared/state.js';
export const listOrders = {
  name: 'list',
  kind: 'query',
  domain: OrderDomain.Orders,
  handler: async () => ({ token: SHARED_TOKEN }),
  effects: { data: [], events: [], external: [], ai: false },
};`,
      );
      await writeFile(
        join(root, 'app/capabilities/index.ts'),
        `export { listOrders } from './list.js';`,
      );
      await writeFile(
        join(root, 'app/server.ts'),
        `import { SHARED_TOKEN } from './shared/state.js';
export const mcpServer = { name: SHARED_TOKEN.id, tokenRef: SHARED_TOKEN };`,
      );

      const result = runSubprocess<{
        caps: string[];
        sameToken: boolean;
        evals: number;
      }>(`
      const { discoverResources } = await import(${JSON.stringify(pathToFileURL(builtDiscover).href)});
      const { loadServerExtensions } = await import(${JSON.stringify(pathToFileURL(builtLoadExt).href)});
      const res = await discoverResources(${JSON.stringify(root)}, { strict: ['capabilities'] });
      const ext = await loadServerExtensions(${JSON.stringify(root)}, res.decisions);
      const out = await res.capabilities[0].handler();
      process.stdout.write(JSON.stringify({
        caps: res.capabilities.map((c) => c.domain + '.' + c.name),
        sameToken: out.token === ext.mcpServer?.tokenRef,
        evals: globalThis.__plumbusSharedEvals ?? 0,
      }));
    `);

      expect(result).toEqual({
        caps: ['orders.list'],
        sameToken: true,
        evals: 1,
      });
    },
  );

  itWithTsx(
    'lazily registers tsx and retries for non-erasable TS (enum) and extensionless relative imports',
    async () => {
      const root = await createAppRoot();
      await mkdir(join(root, 'app/shared'), { recursive: true });
      await writeFile(
        join(root, 'app/shared/helper.ts'),
        `export enum CapDomain { Billing = 'billing' }\nexport const helperName: string = 'fromHelper';`,
      );
      await writeFile(
        join(root, 'app/capabilities/enum-cap.ts'),
        `import { CapDomain, helperName } from '../shared/helper';
export enum Status { Active = 'active' }
export const cap = {
  name: helperName + '_' + Status.Active,
  kind: 'query',
  domain: CapDomain.Billing,
  handler: async () => ({}),
  effects: { data: [], events: [], external: [], ai: false },
};`,
      );

      const result = runSubprocess<{
        caps: Array<{ name: string; domain: string }>;
        tsx: boolean;
      }>(`
      const { discoverResources } = await import(${JSON.stringify(pathToFileURL(builtDiscover).href)});
      const { isTsxRegistered } = await import(${JSON.stringify(pathToFileURL(builtTsLoader).href)});
      const res = await discoverResources(${JSON.stringify(root)});
      process.stdout.write(JSON.stringify({
        caps: res.capabilities.map((c) => ({ name: c.name, domain: c.domain })),
        tsx: isTsxRegistered(),
      }));
    `);

      expect(result).toEqual({
        caps: [{ name: 'fromHelper_active', domain: 'billing' }],
        tsx: false,
      });
    },
  );

  itWithTsx(
    'resolves tsconfig.json compilerOptions.paths aliases and leaves no tsx registered across the pipeline',
    async () => {
      const root = await createAppRoot();
      await mkdir(join(root, 'app/shared'), { recursive: true });
      await writeFile(
        join(root, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: {
            baseUrl: '.',
            paths: { '@shared/*': ['./app/shared/*'] },
          },
        }),
      );
      await writeFile(
        join(root, 'app/shared/meta.ts'),
        `export const DOMAIN: string = 'aliased';\nexport const PREFIX: string = 'aliased-prefix';`,
      );
      await writeFile(
        join(root, 'config/app.config.ts'),
        `import { PREFIX } from '@shared/meta';\nexport const config = { queue: { prefix: PREFIX } };`,
      );
      await writeFile(
        join(root, 'app/capabilities/aliased.ts'),
        `import { DOMAIN } from '@shared/meta';
export const cap = { name: 'aliasedOp', kind: 'query', domain: DOMAIN, handler: async () => ({}), effects: { data: [], events: [], external: [], ai: false } };`,
      );
      await writeFile(
        join(root, 'app/server.ts'),
        `import { DOMAIN } from '@shared/meta';\nexport const mcpServer = { name: DOMAIN };`,
      );

      const result = runSubprocess<{
        prefix: string;
        caps: Array<{ name: string; domain: string }>;
        mcpName: string;
        tsx: boolean;
      }>(`
      const { loadAppConfig } = await import(${JSON.stringify(pathToFileURL(builtAppConfig).href)});
      const { discoverResources } = await import(${JSON.stringify(pathToFileURL(builtDiscover).href)});
      const { loadServerExtensions } = await import(${JSON.stringify(pathToFileURL(builtLoadExt).href)});
      const { isTsxRegistered } = await import(${JSON.stringify(pathToFileURL(builtTsLoader).href)});

      // The config's aliases come from the working directory's tsconfig.json, as in 0.8.12.
      process.chdir(${JSON.stringify(root)});
      const cfg = await loadAppConfig({ env: {} }, ${JSON.stringify(root)});
      const res = await discoverResources(${JSON.stringify(root)});
      const ext = await loadServerExtensions(${JSON.stringify(root)}, res.decisions);
      process.stdout.write(JSON.stringify({
        prefix: cfg.queue.prefix,
        caps: res.capabilities.map((c) => ({ name: c.name, domain: c.domain })),
        mcpName: ext.mcpServer?.name,
        tsx: isTsxRegistered(),
      }));
    `);

      expect(result).toEqual({
        prefix: 'aliased-prefix',
        caps: [{ name: 'aliasedOp', domain: 'aliased' }],
        mcpName: 'aliased',
        tsx: false,
      });
    },
  );

  itWithTsx.each([
    { app: 'with type=module', type: 'module' },
    { app: 'without type=module', type: undefined },
  ])(
    'leaves an import() in a handler to Node in an app $app, as core 0.8.12 did',
    async ({ type }) => {
      const root = await createAppRoot();
      await mkdir(join(root, 'node_modules/untyped'), { recursive: true });
      await mkdir(join(root, 'types'), { recursive: true });
      await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'app', type }));
      // Types for a JavaScript package that ships none: a common use of `paths`.
      await writeFile(
        join(root, 'tsconfig.json'),
        JSON.stringify({ compilerOptions: { paths: { untyped: ['./types/untyped.d.ts'] } } }),
      );
      await writeFile(join(root, 'types/untyped.d.ts'), `export declare function greet(): string;`);
      await writeFile(
        join(root, 'node_modules/untyped/package.json'),
        JSON.stringify({ name: 'untyped', type: 'module', exports: './index.js' }),
      );
      await writeFile(
        join(root, 'node_modules/untyped/index.js'),
        `export const greet = () => 'installed';`,
      );
      await writeFile(
        join(root, 'app/capabilities/greet.ts'),
        `const load = (name: string) => import(name);
export const greet = { name: 'greet', kind: 'query', domain: 'd', handler: async () => (await load('untyped')).greet(), effects: { data: [], events: [], external: [], ai: false } };`,
      );
      await writeFile(join(root, 'app/server.ts'), `export const onFlowError = (): void => {};`);

      const result = runSubprocess<{ first: string; second: string }>(
        `
      const { discoverResources } = await import(${JSON.stringify(pathToFileURL(builtDiscover).href)});
      const { loadServerExtensions } = await import(${JSON.stringify(pathToFileURL(builtLoadExt).href)});
      const { capabilities } = await discoverResources(${JSON.stringify(root)});
      const first = await capabilities[0].handler();
      await loadServerExtensions(${JSON.stringify(root)});
      process.stdout.write(JSON.stringify({ first, second: await capabilities[0].handler() }));
    `,
        root,
      );

      expect(result).toEqual({ first: 'installed', second: 'installed' });
    },
  );

  itWithTsx('loads two apps at the same time and leaves no tsx registered', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'plumbus-ts-loader-two-'));
    directories.push(parent);
    const roots = ['a', 'b'].map((name) => join(parent, name));
    for (const root of roots) {
      const pkg = join(root, 'node_modules/untyped');
      await mkdir(pkg, { recursive: true });
      await mkdir(join(root, 'app/capabilities'), { recursive: true });
      await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'app', type: 'module' }));
      await writeFile(
        join(root, 'tsconfig.json'),
        JSON.stringify({ compilerOptions: { paths: { untyped: ['./untyped.d.ts'] } } }),
      );
      await writeFile(join(root, 'untyped.d.ts'), `export declare function whoami(): string;`);
      await writeFile(join(pkg, 'package.json'), `{ "type": "module", "exports": "./index.js" }`);
      await writeFile(
        join(pkg, 'index.js'),
        `export const whoami = () => ${JSON.stringify(basename(root))};`,
      );
      await writeFile(
        join(root, 'app/capabilities/who.ts'),
        `const load = (name: string) => import(name);
export const who = { name: 'who', kind: 'query', domain: 'd', handler: async () => (await load('untyped')).whoami(), effects: { data: [], events: [], external: [], ai: false } };`,
      );
    }

    const result = runSubprocess<{ names: string[]; tsx: boolean }>(
      `
      const { discoverResources } = await import(${JSON.stringify(pathToFileURL(builtDiscover).href)});
      const { isTsxRegistered } = await import(${JSON.stringify(pathToFileURL(builtTsLoader).href)});
      const apps = await Promise.all(${JSON.stringify(roots)}.map((root) => discoverResources(root)));
      const names = [];
      for (const app of apps) names.push(await app.capabilities[0].handler());
      process.stdout.write(JSON.stringify({ names, tsx: isTsxRegistered() }));
    `,
      parent,
    );

    expect(result).toEqual({ names: ['a', 'b'], tsx: false });
  });

  it('surfaces real syntax errors cleanly without infinite retry and keeps healthy siblings', async () => {
    const root = await createAppRoot();
    await writeFile(join(root, 'app/capabilities/a-broken.ts'), `export const broken = ((;`);
    await writeFile(
      join(root, 'app/capabilities/b-good.ts'),
      `export const good = { name: 'goodCap', kind: 'query', domain: 'ok', handler: async () => ({}), effects: { data: [], events: [], external: [], ai: false } };`,
    );

    const result = runSubprocess<{
      caps: string[];
      failures: Array<{ file: string; kind: string }>;
      strictError: string | null;
    }>(`
      const { discoverResources } = await import(${JSON.stringify(pathToFileURL(builtDiscover).href)});
      const failures = [];
      const res = await discoverResources(${JSON.stringify(root)}, {
        onLoadError: (f) => failures.push({ file: f.file, kind: f.kind }),
      });
      let strictError = null;
      try {
        await discoverResources(${JSON.stringify(root)}, { strict: ['capabilities'] });
      } catch (err) {
        strictError = err.message;
      }
      process.stdout.write(JSON.stringify({
        caps: res.capabilities.map((c) => c.name),
        failures,
        strictError,
      }));
    `);

    expect(result.caps).toEqual(['goodCap']);
    expect(result.failures).toEqual([{ file: 'a-broken.ts', kind: 'capability' }]);
    expect(result.strictError).toContain('Unable to load capability module: a-broken.ts');
  });

  it('does not re-execute side effects on ordinary runtime errors', async () => {
    const root = await createAppRoot();
    await writeFile(
      join(root, 'app/capabilities/boom.ts'),
      `globalThis.__plumbusSideEffectCount = (globalThis.__plumbusSideEffectCount ?? 0) + 1;
throw new Error('runtime boom');`,
    );

    const result = runSubprocess<{ count: number; failures: number }>(`
      const { discoverResources } = await import(${JSON.stringify(pathToFileURL(builtDiscover).href)});
      const failures = [];
      await discoverResources(${JSON.stringify(root)}, { onLoadError: (f) => failures.push(f) });
      process.stdout.write(JSON.stringify({
        count: globalThis.__plumbusSideEffectCount ?? 0,
        failures: failures.length,
      }));
    `);

    expect(result).toEqual({ count: 1, failures: 1 });
  });

  itWithTsx(
    'loads mixed .js -> .js -> .ts chains and deduplicates .js barrel exports without split identity',
    async () => {
      const root = await createAppRoot();
      await mkdir(join(root, 'app/helpers'), { recursive: true });
      await writeFile(join(root, 'config/leaf.ts'), `export const PREFIX: string = 'mixed-js-ts';`);
      await writeFile(join(root, 'config/bridge.js'), `export { PREFIX } from './leaf.js';`);
      await writeFile(
        join(root, 'config/app.config.js'),
        `import { PREFIX } from './bridge.js';\nexport const config = { queue: { prefix: PREFIX } };`,
      );

      await writeFile(
        join(root, 'app/helpers/leaf.ts'),
        `globalThis.__leafEvals = (globalThis.__leafEvals ?? 0) + 1;\nexport const DOMAIN: string = 'mixed';`,
      );
      await writeFile(join(root, 'app/helpers/bridge.js'), `export { DOMAIN } from './leaf.js';`);
      await writeFile(
        join(root, 'app/capabilities/orders.js'),
        `import { DOMAIN } from '../helpers/bridge.js';
globalThis.__ordersJsEvals = (globalThis.__ordersJsEvals ?? 0) + 1;
export const listOrders = { name: 'orders.list', kind: 'query', domain: DOMAIN, handler: async () => ({}), effects: { data: [], events: [], external: [], ai: false } };`,
      );
      await writeFile(
        join(root, 'app/capabilities/index.js'),
        `export { listOrders } from './orders.js';`,
      );

      const result = runSubprocess<{
        prefix: string;
        caps: Array<{ name: string; domain: string }>;
        leafEvals: number;
        ordersEvals: number;
      }>(`
      const { loadAppConfig } = await import(${JSON.stringify(pathToFileURL(builtAppConfig).href)});
      const { discoverResources } = await import(${JSON.stringify(pathToFileURL(builtDiscover).href)});
      const cfg = await loadAppConfig({ env: {} }, ${JSON.stringify(root)});
      const res = await discoverResources(${JSON.stringify(root)});
      process.stdout.write(JSON.stringify({
        prefix: cfg.queue.prefix,
        caps: res.capabilities.map((c) => ({ name: c.name, domain: c.domain })),
        leafEvals: globalThis.__leafEvals ?? 0,
        ordersEvals: globalThis.__ordersJsEvals ?? 0,
      }));
    `);

      expect(result).toEqual({
        prefix: 'mixed-js-ts',
        caps: [{ name: 'orders.list', domain: 'mixed' }],
        leafEvals: 1,
        ordersEvals: 1,
      });
    },
  );

  itLoadsTypeScript(
    'loads config/app.config.ts and TypeScript capabilities in apps without package.json type=module',
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'plumbus-ts-loader-typeless-'));
      directories.push(root);
      await mkdir(join(root, 'config'), { recursive: true });
      await mkdir(join(root, 'app/capabilities'), { recursive: true });
      await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'typeless-app' }));
      await writeFile(
        join(root, 'config/helper.ts'),
        `export const PREFIX: string = 'typeless-prefix';`,
      );
      await writeFile(
        join(root, 'config/app.config.ts'),
        `import { PREFIX } from './helper.js';\nexport default { queue: { prefix: PREFIX } };`,
      );
      await writeFile(
        join(root, 'app/capabilities/hello.ts'),
        `const domain: string = 'typeless';
export const hello = {
  name: 'hello',
  kind: 'query',
  domain,
  handler: async () => ({ ok: true }),
  effects: { data: [], events: [], external: [], ai: false },
};`,
      );

      const result = runSubprocess<{
        prefix: string;
        caps: Array<{ name: string; domain: string }>;
      }>(`
      const { loadAppConfig } = await import(${JSON.stringify(pathToFileURL(builtAppConfig).href)});
      const { discoverResources } = await import(${JSON.stringify(pathToFileURL(builtDiscover).href)});
      const cfg = await loadAppConfig({ env: {} }, ${JSON.stringify(root)});
      const res = await discoverResources(${JSON.stringify(root)});
      process.stdout.write(JSON.stringify({
        prefix: cfg.queue.prefix,
        caps: res.capabilities.map((c) => ({ name: c.name, domain: c.domain })),
      }));
    `);

      expect(result).toEqual({
        prefix: 'typeless-prefix',
        caps: [{ name: 'hello', domain: 'typeless' }],
      });
    },
  );

  itWithTsx(
    'keeps path aliases, JSON imports, require and CommonJS files working in apps without type=module',
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'plumbus-ts-loader-typeless-compat-'));
      directories.push(root);
      await mkdir(join(root, 'config'), { recursive: true });
      await mkdir(join(root, 'lib'), { recursive: true });
      await mkdir(join(root, 'app/capabilities'), { recursive: true });
      await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'typeless-app' }));
      await writeFile(
        join(root, 'tsconfig.json'),
        JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['./*'] } } }),
      );
      await writeFile(join(root, 'lib/alias.ts'), `export const alias: string = 'alias';`);
      await writeFile(join(root, 'lib/data.json'), `{ "value": "json" }`);
      await writeFile(join(root, 'lib/common.cjs'), `exports.common = 'cjs';`);
      await writeFile(
        join(root, 'config/app.config.ts'),
        `import { alias } from '@/lib/alias';
import data from '../lib/data.json';
import { common } from '../lib/common.cjs';
const { basename } = require('node:path');
export default { queue: { prefix: [alias, data.value, common, basename(__dirname)].join('-') } };`,
      );
      await writeFile(
        join(root, 'app/capabilities/hello.ts'),
        `import data from '../../lib/data.json';
const { basename } = require('node:path');
export const hello = {
  name: 'hello',
  kind: 'query',
  domain: data.value + '-' + basename(__dirname),
  handler: async () => ({ ok: true }),
  effects: { data: [], events: [], external: [], ai: false },
};`,
      );

      const result = runSubprocess<{ prefix: string; domains: string[] }>(`
      const { loadAppConfig } = await import(${JSON.stringify(pathToFileURL(builtAppConfig).href)});
      const { discoverResources } = await import(${JSON.stringify(pathToFileURL(builtDiscover).href)});
      process.chdir(${JSON.stringify(root)});
      const cfg = await loadAppConfig({ env: {} }, ${JSON.stringify(root)});
      const res = await discoverResources(${JSON.stringify(root)});
      process.stdout.write(JSON.stringify({
        prefix: cfg.queue.prefix,
        domains: res.capabilities.map((c) => c.domain),
      }));
    `);

      expect(result).toEqual({
        prefix: 'alias-json-cjs-config',
        domains: ['json-capabilities'],
      });
    },
  );

  it.each([
    'module',
    undefined,
  ])('evaluates config/app.config.ts again on every load (package type: %s)', async (type) => {
    const root = await mkdtemp(join(tmpdir(), 'plumbus-ts-loader-reload-'));
    directories.push(root);
    await mkdir(join(root, 'config'), { recursive: true });
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'app', type }));
    const result = runSubprocess<string[]>(`
        const { writeFile } = await import('node:fs/promises');
        const { loadAppConfig } = await import(${JSON.stringify(pathToFileURL(builtAppConfig).href)});
        const prefixes = [];
        for (const prefix of ['first', 'second']) {
          await writeFile(${JSON.stringify(join(root, 'config/app.config.ts'))}, 'export default { queue: { prefix: "' + prefix + '" } };');
          prefixes.push((await loadAppConfig({ env: {} }, ${JSON.stringify(root)})).queue.prefix);
        }
        process.stdout.write(JSON.stringify(prefixes));
      `);
    expect(result).toEqual(['first', 'second']);
  });

  itWithTsx(
    'uses the tsconfig.json of the working directory before the one of the app',
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'plumbus-ts-loader-cwd-'));
      directories.push(root);
      const app = join(root, 'backend');
      await mkdir(join(app, 'app/capabilities'), { recursive: true });
      await writeFile(join(app, 'package.json'), JSON.stringify({ name: 'app', type: 'module' }));
      await writeFile(join(app, 'tsconfig.json'), JSON.stringify({ compilerOptions: {} }));
      await writeFile(
        join(root, 'tsconfig.json'),
        JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['./backend/*'] } } }),
      );
      await writeFile(join(app, 'domain.ts'), `export const domain: string = 'aliased';`);
      await writeFile(
        join(app, 'app/capabilities/a.ts'),
        `import { domain } from '@/domain';
export const a = { name: 'a', kind: 'query', domain, handler: async () => ({}), effects: {} };`,
      );
      const domains = runSubprocess<string[]>(
        `
      const { discoverResources } = await import(${JSON.stringify(pathToFileURL(builtDiscover).href)});
      const res = await discoverResources(${JSON.stringify(app)});
      process.stdout.write(JSON.stringify(res.capabilities.map((c) => c.domain)));
    `,
        root,
      );
      expect(domains).toEqual(['aliased']);
    },
  );

  it('knows the Node releases on which core 0.8.12 never got tsx registered', () => {
    const without = ['22.12.0', '22.18.0', '22.22.2', '24.0.0', '24.10.0', '24.11.0', '25.0.0'];
    const withTsx = ['22.22.3', '22.24.0', '24.11.1', '24.12.0', '25.1.0', '26.0.0', '26.15.1'];
    expect(without.filter((version) => !isNodeWithoutReleasedTsx(version))).toEqual([]);
    expect(withTsx.filter((version) => isNodeWithoutReleasedTsx(version))).toEqual([]);
  });

  it.skipIf(!hasNativeTypeStripping()).each([
    { app: 'without type=module', type: undefined },
    { app: 'with type=module and a workspace package without it', type: 'module' },
  ])('leaves an app $app to Node 24.0–24.11.0, as core 0.8.12 did', async ({ type }) => {
    const root = await mkdtemp(join(tmpdir(), 'plumbus-ts-loader-old-node-'));
    directories.push(root);
    const framework = join(root, 'node_modules/framework');
    await mkdir(framework, { recursive: true });
    await mkdir(join(root, 'app/capabilities'), { recursive: true });
    await mkdir(join(root, 'app/shared'), { recursive: true });
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'app', type }));
    // Like `@plumbus/core`: ESM with only an `import` condition, so loading a file that imports it
    // as CommonJS (what tsx does without "type": "module") fails.
    await writeFile(
      join(framework, 'package.json'),
      JSON.stringify({ name: 'framework', type: 'module', exports: { import: './index.js' } }),
    );
    await writeFile(join(framework, 'index.js'), `export const domain = 'demo';`);
    await writeFile(join(root, 'app/shared/package.json'), JSON.stringify({ name: 'shared' }));
    await writeFile(
      join(root, 'app/shared/index.ts'),
      `import { domain } from 'framework';\nexport const shared: string = domain;`,
    );
    await writeFile(
      join(root, 'app/capabilities/hello.ts'),
      `import { shared } from '../shared/index.ts';
export const hello = {
  name: 'hello',
  kind: 'query',
  domain: shared,
  handler: async () => ({ ok: true }),
  effects: { data: [], events: [], external: [], ai: false },
};`,
    );
    await writeFile(
      join(root, 'app/server.ts'),
      `import { domain } from 'framework';\nexport const onFlowError = (): string => domain;`,
    );

    const result = runSubprocess<{ caps: string[]; server: boolean; tsx: boolean }>(`
      const load = (file) => import(file);
      Object.defineProperty(process.versions, 'node', { value: '24.10.0' });
      const { discoverResources } = await load(${JSON.stringify(pathToFileURL(builtDiscover).href)});
      const { loadServerExtensions } = await load(${JSON.stringify(pathToFileURL(builtLoadExtensions).href)});
      const { isTsxRegistered } = await load(${JSON.stringify(pathToFileURL(builtTsLoader).href)});
      const res = await discoverResources(${JSON.stringify(root)});
      const server = await loadServerExtensions(${JSON.stringify(root)});
      process.stdout.write(JSON.stringify({
        caps: res.capabilities.map((c) => c.name + ':' + c.domain),
        server: typeof server.onFlowError === 'function',
        tsx: isTsxRegistered(),
      }));
    `);

    expect(result).toEqual({ caps: ['hello:demo'], server: true, tsx: false });
  });
});
