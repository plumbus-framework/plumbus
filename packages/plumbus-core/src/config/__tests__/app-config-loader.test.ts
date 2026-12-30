import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Node's native loader rejects things tsx accepts (an extensionless relative import, for
// example), so a .js config must keep registering tsx on the shared ESM loader outside
// compiled voice workers (without tsImport(), which spawns a duplicate module graph).
const unregister = vi.fn();
const register = vi.fn(() => unregister);
vi.mock('tsx/esm/api', () => ({ register }));

const { loadAppConfig } = await import('../app-config.js');

const builtAppConfig = fileURLToPath(
  new URL('../../../dist/config/app-config.js', import.meta.url),
);

const directories: string[] = [];
afterEach(async () => {
  register.mockClear();
  unregister.mockClear();
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function jsConfigApp(source = `export const config = { queue: { prefix: 'native' } };`) {
  const root = await mkdtemp(join(tmpdir(), 'plumbus-config-'));
  directories.push(root);
  await mkdir(join(root, 'config'));
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'app', type: 'module' }));
  await writeFile(join(root, 'config/app.config.js'), source);
  return root;
}

function runBuiltLoadAppConfig(
  root: string,
  moduleOptions: { javascriptOnly?: boolean } = {},
  forbidTsx = false,
): { prefix: string } {
  const loader = forbidTsx
    ? `export async function resolve(s, c, n) {
        if (s === 'tsx/esm/api' || s.includes('/tsx/')) {
          throw new Error('unexpected tsx import: ' + s);
        }
        const r = await n(s, c);
        if (/\\/(tsx|esbuild)\\//.test(r.url)) {
          throw new Error('unexpected tsx import: ' + r.url);
        }
        return r;
      }`
    : '';
  const script = `
    ${
      forbidTsx
        ? `import { register } from 'node:module';
           register('data:text/javascript,' + encodeURIComponent(${JSON.stringify(loader)}), import.meta.url);`
        : ''
    }
    const { loadAppConfig } = await import(${JSON.stringify(pathToFileURL(builtAppConfig).href)});
    const cfg = await loadAppConfig({ env: {} }, ${JSON.stringify(root)}, ${JSON.stringify(moduleOptions)});
    process.stdout.write(JSON.stringify({ prefix: cfg.queue.prefix }));
  `;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
  });
  return JSON.parse(out) as { prefix: string };
}

describe('app.config.js loading', () => {
  it('registers tsx on the shared ESM loader in ordinary mode and unregisters afterwards', async () => {
    const config = await loadAppConfig({ env: {} }, await jsConfigApp());
    expect(register).toHaveBeenCalledOnce();
    expect(unregister).toHaveBeenCalledOnce();
    expect(config.queue.prefix).toBe('native');
  });

  it('loads plain app.config.js natively when tsx cannot be loaded', async () => {
    const root = await jsConfigApp();
    expect(runBuiltLoadAppConfig(root, {}, true).prefix).toBe('native');
  });

  it('goes through tsx in ordinary mode when app.config.js imports a .ts sibling', async () => {
    const root = await jsConfigApp(
      `import { prefix } from './helper.js';\nexport const config = { queue: { prefix } };`,
    );
    await writeFile(join(root, 'config/helper.ts'), `export const prefix: string = 'via-tsx';`);
    expect(runBuiltLoadAppConfig(root).prefix).toBe('via-tsx');
  });

  it('is imported natively, without tsx, in JavaScript-only (compiled voice) mode', async () => {
    const root = await jsConfigApp();
    const config = await loadAppConfig({ env: {} }, root, { javascriptOnly: true });
    expect(register).not.toHaveBeenCalled();
    expect(unregister).not.toHaveBeenCalled();
    expect(config.queue.prefix).toBe('native');
    expect(runBuiltLoadAppConfig(root, { javascriptOnly: true }, true).prefix).toBe('native');
  });

  it('forwards database pool env vars through loadAppConfig only when DATABASE_POOL_ENFORCE=true', async () => {
    const root = await jsConfigApp();
    const withoutEnforce = await loadAppConfig(
      {
        env: {
          DATABASE_POOL_SIZE: '7',
          DATABASE_POOL_IDLE_TIMEOUT_SEC: '20',
          DATABASE_POOL_CONNECT_TIMEOUT_SEC: '15',
        },
      },
      root,
      { javascriptOnly: true },
    );
    expect(withoutEnforce.database.poolSize).toBe(7);
    expect(withoutEnforce.database.poolEnforce).toBe(false);

    const withEnforce = await loadAppConfig(
      {
        env: {
          DATABASE_POOL_SIZE: '7',
          DATABASE_POOL_ENFORCE: 'true',
          DATABASE_POOL_IDLE_TIMEOUT_SEC: '20',
          DATABASE_POOL_CONNECT_TIMEOUT_SEC: '15',
        },
      },
      root,
      { javascriptOnly: true },
    );
    expect(withEnforce.database.poolSize).toBe(7);
    expect(withEnforce.database.poolEnforce).toBe(true);
    expect(withEnforce.database.poolIdleTimeoutSec).toBe(20);
    expect(withEnforce.database.poolConnectTimeoutSec).toBe(15);

    const disabledEnforce = await loadAppConfig(
      {
        env: {
          DATABASE_POOL_SIZE: '7',
          DATABASE_POOL_ENFORCE: 'false',
          DATABASE_POOL_IDLE_TIMEOUT_SEC: '0',
        },
      },
      root,
      { javascriptOnly: true },
    );
    expect(disabledEnforce.database.poolEnforce).toBe(false);
    expect(disabledEnforce.database.poolIdleTimeoutSec).toBe(0);
  });
});
