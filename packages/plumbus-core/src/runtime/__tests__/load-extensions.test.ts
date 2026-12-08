import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveIdempotencyStoreExtension } from '../bootstrap.js';
import { loadServerExtensions } from '../load-extensions.js';

const directories: string[] = [];

async function appWithServer(source: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'plumbus-load-extensions-'));
  directories.push(root);
  await mkdir(join(root, 'app'));
  await writeFile(join(root, 'app', 'server.js'), source);
  return root;
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('loadServerExtensions', () => {
  it('loads an authenticationRuntime exported by name', async () => {
    const root = await appWithServer(
      'export const authenticationRuntime = { authenticator: { kind: "named" } };\n',
    );
    const extensions = await loadServerExtensions(root);
    expect(extensions.authenticationRuntime).toEqual({ authenticator: { kind: 'named' } });
  });

  it('loads an authenticationRuntime from the default export', async () => {
    const root = await appWithServer(
      'export default { authenticationRuntime: { authenticator: { kind: "default" } } };\n',
    );
    const extensions = await loadServerExtensions(root);
    expect(extensions.authenticationRuntime).toEqual({ authenticator: { kind: 'default' } });
  });

  it('leaves authenticationRuntime unset when app/server.js does not export one', async () => {
    const root = await appWithServer('export const onRoutesRegistered = () => {};\n');
    const extensions = await loadServerExtensions(root);
    expect(extensions).not.toHaveProperty('authenticationRuntime');
    expect(typeof extensions.onRoutesRegistered).toBe('function');
  });

  it('loads an mcpServer identity export (named or default)', async () => {
    const named = await appWithServer(
      'export const mcpServer = { name: "acme-mcp", instructions: (auth) => "hi " + auth.userId };\n',
    );
    const extensions = await loadServerExtensions(named);
    expect(extensions.mcpServer?.name).toBe('acme-mcp');
    expect(typeof extensions.mcpServer?.instructions).toBe('function');

    const fromDefault = await appWithServer('export default { mcpServer: { title: "Acme" } };\n');
    expect((await loadServerExtensions(fromDefault)).mcpServer).toEqual({ title: 'Acme' });
  });

  it('loads an idempotencyStore export (store or db factory) and resolves it', async () => {
    const root = await appWithServer(
      'export const idempotencyStore = (db) => ({ db, claim: async () => ({ status: "new" }), complete: async () => {}, abort: async () => {} });\n',
    );
    const extensions = await loadServerExtensions(root);
    expect(typeof extensions.idempotencyStore).toBe('function');
    const db = { name: 'db' } as never;
    const store = resolveIdempotencyStoreExtension(extensions.idempotencyStore, db);
    expect((store as unknown as { db: unknown }).db).toBe(db);

    const plain = {
      claim: async () => ({ status: 'new' as const }),
      complete: async () => {},
      abort: async () => {},
    };
    expect(resolveIdempotencyStoreExtension(plain, db)).toBe(plain);
    expect(resolveIdempotencyStoreExtension(undefined, db)).toBeUndefined();
  });
});
