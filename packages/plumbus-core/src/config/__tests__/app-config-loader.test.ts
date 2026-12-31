import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { loadAppConfig } from '../app-config.js';

const builtAppConfig = fileURLToPath(
  new URL('../../../dist/config/app-config.js', import.meta.url),
);

const directories: string[] = [];
afterEach(async () => {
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
  it('goes through tsx in ordinary mode, as before 0.8.3', async () => {
    // Node's own loader rejects an extensionless relative import.
    const root = await jsConfigApp(
      `import { prefix } from './helper';\nexport const config = { queue: { prefix } };`,
    );
    await writeFile(join(root, 'config/helper.js'), `export const prefix = 'via-tsx';`);
    expect(runBuiltLoadAppConfig(root).prefix).toBe('via-tsx');
  });

  it('loads an app.config.js that imports a .ts sibling', async () => {
    const root = await jsConfigApp(
      `import { prefix } from './helper.js';\nexport const config = { queue: { prefix } };`,
    );
    await writeFile(join(root, 'config/helper.ts'), `export const prefix: string = 'via-tsx';`);
    expect(runBuiltLoadAppConfig(root).prefix).toBe('via-tsx');
  });

  it('is imported natively, without tsx, in JavaScript-only (compiled voice) mode', async () => {
    const root = await jsConfigApp();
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
