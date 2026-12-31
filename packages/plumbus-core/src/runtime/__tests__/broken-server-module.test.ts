import { appWithServer } from './server-fixture.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadServerExtensions } from '../load-extensions.js';
import { STRICT_DISCOVERY_ENV } from '../strict-discovery.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('app/server that cannot load', () => {
  it('is reported, because its hooks and spending limits are missing', async () => {
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubEnv(STRICT_DISCOVERY_ENV, '');
    const root = await appWithServer('throw new Error("secret contents");');
    expect((await loadServerExtensions(root)).aiSpendLimiter).toBeUndefined();
    expect(stderr.mock.calls[0]?.[0]).toContain('app/server.js');
    expect(stderr.mock.calls[0]?.[0]).not.toContain('secret contents');
  });

  it('stops startup with PLUMBUS_STRICT_DISCOVERY=true', async () => {
    vi.stubEnv(STRICT_DISCOVERY_ENV, 'true');
    const root = await appWithServer('throw new Error("secret contents");');
    await expect(loadServerExtensions(root)).rejects.toThrow('Unable to load app/server.js');
  });

  it('loads the aiSpendLimiter export', async () => {
    const root = await appWithServer('export const aiSpendLimiter = (db) => ({ db });');
    expect((await loadServerExtensions(root)).aiSpendLimiter).toBeTypeOf('function');
  });
});
