import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadServerExtensions } from '../load-extensions.js';
import { STRICT_DISCOVERY_ENV } from '../strict-discovery.js';

const roots: string[] = [];
function appWithServer(source: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'plumbus-server-module-'));
  roots.push(root);
  fs.mkdirSync(path.join(root, 'app'));
  fs.writeFileSync(path.join(root, 'app', 'server.js'), source);
  return root;
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('app/server that cannot load', () => {
  it('is reported, because its hooks and spending limits are missing', async () => {
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubEnv(STRICT_DISCOVERY_ENV, '');
    const root = appWithServer('throw new Error("secret contents");');
    expect((await loadServerExtensions(root)).aiSpendLimiter).toBeUndefined();
    expect(stderr.mock.calls[0]?.[0]).toContain('app/server.js');
    expect(stderr.mock.calls[0]?.[0]).not.toContain('secret contents');
  });

  it('stops startup with PLUMBUS_STRICT_DISCOVERY=true', async () => {
    vi.stubEnv(STRICT_DISCOVERY_ENV, 'true');
    const root = appWithServer('throw new Error("secret contents");');
    await expect(loadServerExtensions(root)).rejects.toThrow('Unable to load app/server.js');
  });

  it('loads the aiSpendLimiter export', async () => {
    const root = appWithServer('export const aiSpendLimiter = (db) => ({ db });');
    expect((await loadServerExtensions(root)).aiSpendLimiter).toBeTypeOf('function');
  });
});
