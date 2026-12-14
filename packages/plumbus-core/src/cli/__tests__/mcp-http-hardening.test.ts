import { describe, expect, it } from 'vitest';
import {
  checkMcpHttpHardeningSupport,
  MIN_MCP_FILTER_DISCOVERY_GUARD_VERSION,
  MIN_MCP_REQUEST_GUARD_VERSION,
  resolveMcpHttpHardening,
} from '../commands/mcp.js';

describe('resolveMcpHttpHardening', () => {
  it('returns no options when nothing is configured', () => {
    expect(resolveMcpHttpHardening({}, {})).toEqual({ ok: true, value: {} });
  });

  it('collects repeatable and comma-separated flags', () => {
    const result = resolveMcpHttpHardening(
      {
        allowedHost: ['mcp.example.com', 'api.example.com:8443, other.example.com'],
        allowedOrigin: ['https://app.example.com'],
        maxSessionsPerPrincipal: '8',
      },
      {},
    );
    expect(result).toEqual({
      ok: true,
      value: {
        allowedHosts: ['mcp.example.com', 'api.example.com:8443', 'other.example.com'],
        allowedOrigins: ['https://app.example.com'],
        maxSessionsPerPrincipal: 8,
      },
    });
  });

  it('falls back to environment variables', () => {
    const result = resolveMcpHttpHardening(
      {},
      {
        PLUMBUS_MCP_ALLOWED_HOSTS: 'mcp.example.com,localhost:3001',
        PLUMBUS_MCP_ALLOWED_ORIGINS: 'https://app.example.com',
        PLUMBUS_MCP_MAX_SESSIONS_PER_PRINCIPAL: '4',
      },
    );
    expect(result).toEqual({
      ok: true,
      value: {
        allowedHosts: ['mcp.example.com', 'localhost:3001'],
        allowedOrigins: ['https://app.example.com'],
        maxSessionsPerPrincipal: 4,
      },
    });
  });

  it('passes *.domain wildcard hosts through to the runtime (validated there)', () => {
    const result = resolveMcpHttpHardening({ allowedHost: ['*.example.com'] }, {});
    expect(result).toEqual({ ok: true, value: { allowedHosts: ['*.example.com'] } });
  });

  it('prefers flags over environment variables', () => {
    const result = resolveMcpHttpHardening(
      { allowedHost: ['flag.example.com'] },
      { PLUMBUS_MCP_ALLOWED_HOSTS: 'env.example.com' },
    );
    expect(result.ok && result.value.allowedHosts).toEqual(['flag.example.com']);
  });

  it.each(['0', '-1', '1.5', 'abc'])('fails closed for max sessions %s', (raw) => {
    const result = resolveMcpHttpHardening({ maxSessionsPerPrincipal: raw }, {});
    expect(result.ok).toBe(false);
  });

  it('fails closed for an oversized host entry', () => {
    const result = resolveMcpHttpHardening({ allowedHost: ['a'.repeat(300)] }, {});
    expect(result.ok).toBe(false);
  });

  it('fails closed for a flag list that is empty after trimming', () => {
    const result = resolveMcpHttpHardening({ allowedHost: [' , '] }, {});
    expect(result).toEqual({
      ok: false,
      message: 'Invalid MCP HTTP option --allowed-host: set but empty',
    });
  });

  it.each([
    ['PLUMBUS_MCP_ALLOWED_HOSTS', ''],
    ['PLUMBUS_MCP_ALLOWED_HOSTS', ' , '],
    ['PLUMBUS_MCP_ALLOWED_ORIGINS', ''],
    ['PLUMBUS_MCP_MAX_SESSIONS_PER_PRINCIPAL', ''],
    ['PLUMBUS_MCP_MAX_SESSIONS_PER_PRINCIPAL', '  '],
  ])('treats an empty %s=%j as an error, not as unset', (name, value) => {
    const result = resolveMcpHttpHardening({}, { [name]: value });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toMatch(/empty/);
  });
});

describe('resolveMcpHttpHardening — filterAnonymousDiscovery', () => {
  it('sets it from the flag', () => {
    expect(resolveMcpHttpHardening({ filterAnonymousDiscovery: true }, {})).toEqual({
      ok: true,
      value: { filterAnonymousDiscovery: true },
    });
  });

  it('sets it from PLUMBUS_MCP_FILTER_ANONYMOUS_DISCOVERY=true and leaves it unset for false', () => {
    expect(resolveMcpHttpHardening({}, { PLUMBUS_MCP_FILTER_ANONYMOUS_DISCOVERY: 'true' })).toEqual(
      { ok: true, value: { filterAnonymousDiscovery: true } },
    );
    expect(
      resolveMcpHttpHardening({}, { PLUMBUS_MCP_FILTER_ANONYMOUS_DISCOVERY: 'false' }),
    ).toEqual({ ok: true, value: {} });
  });

  it('fails closed for any other variable value', () => {
    for (const raw of ['', 'yes', '1']) {
      const result = resolveMcpHttpHardening({}, { PLUMBUS_MCP_FILTER_ANONYMOUS_DISCOVERY: raw });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.message).toMatch(/filterAnonymousDiscovery/);
    }
  });
});

describe('checkMcpHttpHardeningSupport', () => {
  it('refuses filterAnonymousDiscovery on a runtime that would ignore it', () => {
    for (const runtime of [{}, { MCP_REQUEST_GUARD_VERSION: MIN_MCP_REQUEST_GUARD_VERSION }]) {
      const result = checkMcpHttpHardeningSupport(runtime, { filterAnonymousDiscovery: true });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.message).toMatch(/--filter-anonymous-discovery/);
    }
    expect(
      checkMcpHttpHardeningSupport(
        { MCP_REQUEST_GUARD_VERSION: MIN_MCP_FILTER_DISCOVERY_GUARD_VERSION },
        { filterAnonymousDiscovery: true },
      ),
    ).toEqual({ ok: true, value: { guarded: true } });
  });

  it('accepts filterAnonymousDiscovery from the workspace @plumbus/mcp', async () => {
    const runtime = (await import('@plumbus/mcp')) as { MCP_REQUEST_GUARD_VERSION?: unknown };
    expect(checkMcpHttpHardeningSupport(runtime, { filterAnonymousDiscovery: true }).ok).toBe(true);
  });

  it('accepts a runtime that exports a current guard marker', () => {
    expect(
      checkMcpHttpHardeningSupport(
        { MCP_REQUEST_GUARD_VERSION: MIN_MCP_REQUEST_GUARD_VERSION },
        { allowedHosts: ['mcp.example.com'] },
      ),
    ).toEqual({ ok: true, value: { guarded: true } });
  });

  it('fails clearly when hardening is requested from a runtime without the guard', () => {
    for (const runtime of [
      {},
      { MCP_REQUEST_GUARD_VERSION: 1 },
      { MCP_REQUEST_GUARD_VERSION: '2' },
    ]) {
      for (const hardening of [
        { allowedHosts: ['mcp.example.com'] },
        { allowedOrigins: ['https://app.example.com'] },
        { maxSessionsPerPrincipal: 4 },
      ]) {
        const result = checkMcpHttpHardeningSupport(runtime, hardening);
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.message).toMatch(/does not support/);
      }
    }
  });

  it('lets an old runtime start without hardening options (reported as unguarded)', () => {
    expect(checkMcpHttpHardeningSupport({}, {})).toEqual({ ok: true, value: { guarded: false } });
  });

  it('matches the marker the workspace @plumbus/mcp exports', async () => {
    const runtime = (await import('@plumbus/mcp')) as { MCP_REQUEST_GUARD_VERSION?: unknown };
    expect(checkMcpHttpHardeningSupport(runtime, { allowedHosts: ['x.example'] }).ok).toBe(true);
  });
});
