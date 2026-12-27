import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveIdempotencyStoreExtension } from '../bootstrap.js';
import { loadServerExtensions } from '../load-extensions.js';

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function writeServerModule(source: string): Promise<string> {
  const cwd = await mkdtemp(path.join(tmpdir(), 'plumbus-server-ext-'));
  dirs.push(cwd);
  await mkdir(path.join(cwd, 'app'));
  await writeFile(path.join(cwd, 'app/server.js'), source, 'utf8');
  return cwd;
}

describe('loadServerExtensions', () => {
  it('loads an optional credentials catalog from app/server.js', async () => {
    const cwd = await writeServerModule('export const credentials = { id: "host-catalog" };\n');
    const extensions = await loadServerExtensions(cwd);
    expect(extensions.credentials).toEqual({ id: 'host-catalog' });
  });

  it('refuses to start without app/server.js when that file cannot be loaded, and names the cause', async () => {
    const thrown = await writeServerModule(`throw new Error('DATABASE_URL is not set');`);
    await expect(loadServerExtensions(thrown)).rejects.toThrow(
      'app/server.js could not be loaded: DATABASE_URL is not set',
    );
    const missing = await writeServerModule(`import './not-there.js';`);
    await expect(loadServerExtensions(missing)).rejects.toThrow(
      /app\/server\.js could not be loaded: .*not-there/,
    );
  });

  it('refuses to start when app/server.js is a link whose target is gone', async () => {
    const cwd = await writeServerModule('');
    await rm(path.join(cwd, 'app/server.js'));
    await symlink(path.join(cwd, 'gone.js'), path.join(cwd, 'app/server.js'));
    await expect(loadServerExtensions(cwd)).rejects.toThrow('app/server.js could not be loaded');
  });

  it('starts with no hooks when the app has no app/server file', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'plumbus-no-server-'));
    dirs.push(cwd);
    expect(await loadServerExtensions(cwd)).toEqual({});
  });

  it('loads opt-in requestIds only when expose is exactly true', async () => {
    const on = await loadServerExtensions(
      await writeServerModule('export const requestIds = { expose: true };\n'),
    );
    expect(on.requestIds).toEqual({ expose: true });
    const off = await loadServerExtensions(
      await writeServerModule('export const requestIds = { expose: "yes" };\n'),
    );
    expect(off.requestIds).toBeUndefined();
    const absent = await loadServerExtensions(
      await writeServerModule('export function onRoutesRegistered() {}\n'),
    );
    expect(absent.requestIds).toBeUndefined();
  });

  it('loads opt-in rejectActionsOverGet only when it is exactly true', async () => {
    const on = await loadServerExtensions(
      await writeServerModule('export const rejectActionsOverGet = true;\n'),
    );
    expect(on.rejectActionsOverGet).toBe(true);
    const off = await loadServerExtensions(
      await writeServerModule('export const rejectActionsOverGet = "yes";\n'),
    );
    expect(off.rejectActionsOverGet).toBeUndefined();
    const absent = await loadServerExtensions(
      await writeServerModule('export function onRoutesRegistered() {}\n'),
    );
    expect(absent.rejectActionsOverGet).toBeUndefined();
  });

  it('loads onAuditWriteFailure only when it is a function', async () => {
    const on = await loadServerExtensions(
      await writeServerModule('export function onAuditWriteFailure() {}\n'),
    );
    expect(typeof on.onAuditWriteFailure).toBe('function');
    const off = await loadServerExtensions(
      await writeServerModule('export const onAuditWriteFailure = "alert";\n'),
    );
    expect(off.onAuditWriteFailure).toBeUndefined();
  });

  it('leaves credentials unset when app/server.js does not export it', async () => {
    const cwd = await writeServerModule('export function onRoutesRegistered() {}\n');
    const extensions = await loadServerExtensions(cwd);
    expect(extensions.credentials).toBeUndefined();
  });

  it('loads provider concurrency, propagation, and span hooks from app/server.js', async () => {
    const cwd = await writeServerModule(
      [
        'export const aiProviderConcurrency = { maxConcurrentCalls: 3 };',
        'export const resolveAIProviderHeaders = () => ({ traceparent: "00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01" });',
        'export const onAIProviderSpan = () => undefined;',
        '',
      ].join('\n'),
    );
    const extensions = await loadServerExtensions(cwd);
    expect(extensions.aiProviderConcurrency).toEqual({ maxConcurrentCalls: 3 });
    expect(typeof extensions.resolveAIProviderHeaders).toBe('function');
    expect(typeof extensions.onAIProviderSpan).toBe('function');
  });

  it('loads the data-plane resolver family from app/server.js', async () => {
    const cwd = await writeServerModule(
      [
        'export const dataPlaneResolver = { resolve: async (ref) => ({ ref }) };',
        'export const listTenantRefs = async () => ["tenant-a"];',
        'export const untenantedDataPlane = "control-plane";',
        'export const requestDataPlane = "control-plane";',
        'export const workerDataPlane = "control-plane";',
        'export const resolveTenantRef = (auth) => auth.tenantId;',
        '',
      ].join('\n'),
    );
    const extensions = await loadServerExtensions(cwd);
    expect(typeof extensions.dataPlaneResolver?.resolve).toBe('function');
    expect(await extensions.listTenantRefs?.()).toEqual(['tenant-a']);
    expect(extensions.untenantedDataPlane).toBe('control-plane');
    expect(extensions.requestDataPlane).toBe('control-plane');
    expect(extensions.workerDataPlane).toBe('control-plane');
    expect(
      extensions.resolveTenantRef?.({ tenantId: 't', roles: [], scopes: [], provider: 'x' }),
    ).toBe('t');
  });

  it('ignores a resolver without resolve and policies outside the vocabulary', async () => {
    const cwd = await writeServerModule(
      [
        'export const dataPlaneResolver = { notResolve: true };',
        'export const untenantedDataPlane = "anything-goes";',
        'export const requestDataPlane = "wherever";',
        'export const workerDataPlane = "elsewhere";',
        'export const listTenantRefs = ["not", "a", "function"];',
        '',
      ].join('\n'),
    );
    const extensions = await loadServerExtensions(cwd);
    expect(extensions.dataPlaneResolver).toBeUndefined();
    expect(extensions.untenantedDataPlane).toBeUndefined();
    expect(extensions.requestDataPlane).toBeUndefined();
    expect(extensions.workerDataPlane).toBeUndefined();
    expect(extensions.listTenantRefs).toBeUndefined();
  });

  it('loads an idempotencyStore exported from app/server.js and ignores a malformed one', async () => {
    const cwd = await writeServerModule(
      'export const idempotencyStore = { kind: "database", claim() {}, complete() {}, abort() {} };\n',
    );
    expect((await loadServerExtensions(cwd)).idempotencyStore?.kind).toBe('database');
    const malformed = await writeServerModule('export const idempotencyStore = { claim() {} };\n');
    expect((await loadServerExtensions(malformed)).idempotencyStore).toBeUndefined();
  });

  it('loads an onBoot hook exported by name or on the default export', async () => {
    const named = await writeServerModule('export async function onBoot() {}\n');
    expect(typeof (await loadServerExtensions(named)).onBoot).toBe('function');
    const fromDefault = await writeServerModule('export default { onBoot: () => {} };\n');
    expect(typeof (await loadServerExtensions(fromDefault)).onBoot).toBe('function');
    const notAFunction = await writeServerModule('export const onBoot = 1;\n');
    expect((await loadServerExtensions(notAFunction)).onBoot).toBeUndefined();
  });

  it('loads an onShutdown hook exported by name or on the default export', async () => {
    const named = await writeServerModule('export async function onShutdown() {}\n');
    expect(typeof (await loadServerExtensions(named)).onShutdown).toBe('function');
    const fromDefault = await writeServerModule('export default { onShutdown: () => {} };\n');
    expect(typeof (await loadServerExtensions(fromDefault)).onShutdown).toBe('function');
    const notAFunction = await writeServerModule('export const onShutdown = true;\n');
    expect((await loadServerExtensions(notAFunction)).onShutdown).toBeUndefined();
  });

  it('loads an onFlowDefinitionUnavailable hook exported by name or on the default export', async () => {
    const named = await writeServerModule('export function onFlowDefinitionUnavailable() {}\n');
    expect(typeof (await loadServerExtensions(named)).onFlowDefinitionUnavailable).toBe('function');
    const fromDefault = await writeServerModule(
      'export default { onFlowDefinitionUnavailable: async () => {} };\n',
    );
    expect(typeof (await loadServerExtensions(fromDefault)).onFlowDefinitionUnavailable).toBe(
      'function',
    );
    const notAFunction = await writeServerModule('export const onFlowDefinitionUnavailable = 1;\n');
    expect((await loadServerExtensions(notAFunction)).onFlowDefinitionUnavailable).toBeUndefined();
  });

  it('loads an authorizeFlowAccess hook exported by name or on the default export', async () => {
    const named = await writeServerModule(
      'export async function authorizeFlowAccess() { return true; }\n',
    );
    expect(typeof (await loadServerExtensions(named)).authorizeFlowAccess).toBe('function');
    const fromDefault = await writeServerModule(
      'export default { authorizeFlowAccess: () => false };\n',
    );
    expect(typeof (await loadServerExtensions(fromDefault)).authorizeFlowAccess).toBe('function');
    const notAFunction = await writeServerModule('export const authorizeFlowAccess = true;\n');
    expect((await loadServerExtensions(notAFunction)).authorizeFlowAccess).toBeUndefined();
  });

  it('loads an authenticationRuntime exported by name', async () => {
    const root = await writeServerModule(
      'export const authenticationRuntime = { authenticator: { kind: "named" } };\n',
    );
    const extensions = await loadServerExtensions(root);
    expect(extensions.authenticationRuntime).toEqual({ authenticator: { kind: 'named' } });
  });

  it('loads an authenticationRuntime from the default export', async () => {
    const root = await writeServerModule(
      'export default { authenticationRuntime: { authenticator: { kind: "default" } } };\n',
    );
    const extensions = await loadServerExtensions(root);
    expect(extensions.authenticationRuntime).toEqual({ authenticator: { kind: 'default' } });
  });

  it('leaves authenticationRuntime unset when app/server.js does not export one', async () => {
    const root = await writeServerModule('export const onRoutesRegistered = () => {};\n');
    const extensions = await loadServerExtensions(root);
    expect(extensions).not.toHaveProperty('authenticationRuntime');
    expect(typeof extensions.onRoutesRegistered).toBe('function');
  });

  it('loads an mcpServer identity export (named or default)', async () => {
    const named = await writeServerModule(
      'export const mcpServer = { name: "acme-mcp", instructions: (auth) => "hi " + auth.userId };\n',
    );
    const extensions = await loadServerExtensions(named);
    expect(extensions.mcpServer?.name).toBe('acme-mcp');
    expect(typeof extensions.mcpServer?.instructions).toBe('function');

    const fromDefault = await writeServerModule(
      'export default { mcpServer: { title: "Acme" } };\n',
    );
    expect((await loadServerExtensions(fromDefault)).mcpServer).toEqual({ title: 'Acme' });
  });

  it('loads an idempotencyStore export (store or db factory) and resolves it', async () => {
    const root = await writeServerModule(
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
