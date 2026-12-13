import { describe, expect, it, vi } from 'vitest';
import {
  createMcpRequestGuard,
  type GuardedRequest,
  MCP_REQUEST_GUARD_VERSION,
  type McpRequestGuardOptions,
} from '../transports/request-guard.js';

function req(
  headers: Record<string, string | string[] | undefined>,
  localAddress?: string,
): GuardedRequest {
  return { headers, socket: { localAddress } };
}

/** Guard with a captured warning sink. */
function guardWith(options: McpRequestGuardOptions = {}) {
  const warnings: string[] = [];
  const guard = createMcpRequestGuard({ ...options, onWarning: (m) => warnings.push(m) });
  return { guard, warnings };
}

/** A DNS-rebinding request: the browser treats the attacker name as same-origin. */
function rebinding(host: string, localAddress: string | undefined): GuardedRequest {
  return req({ host, origin: `http://${host}`, 'sec-fetch-site': 'same-origin' }, localAddress);
}

const LOOPBACK_SOCKETS = ['127.0.0.1', '127.1.2.3', '::1', '::ffff:127.0.0.1'];

describe('createMcpRequestGuard — default (upgrade compatibility)', () => {
  it('serves browsers that address the server by any IP literal (cannot be DNS rebinding)', () => {
    const { guard } = guardWith();
    for (const local of LOOPBACK_SOCKETS) {
      // The CLI prints http://0.0.0.0:<port>/mcp/discovery; a LAN-IP port-forward arrives on loopback.
      for (const host of ['0.0.0.0:3001', '192.168.1.10:8080', '[2001:db8::1]:3001']) {
        expect(guard(rebinding(host, local))).toBe(undefined);
      }
      // A DNS name is still refused (the rebinding attack).
      expect(guard(rebinding('attacker.example:3001', local))?.status).toBe(403);
    }
    // Strict mode keeps the narrower rule: only the socket's own IP literal.
    const strict = guardWith({ hostCheck: 'strict' }).guard;
    expect(strict(req({ host: '192.168.1.10:8080' }, '127.0.0.1'))?.status).toBe(403);
    expect(strict(req({ host: '127.0.0.1:3001' }, '127.0.0.1'))).toBe(undefined);
  });

  it('exports a feature marker for the CLI', () => {
    expect(MCP_REQUEST_GUARD_VERSION).toBeGreaterThanOrEqual(2);
  });

  it('serves non-browser clients on any Host and any socket, warning once', () => {
    const { guard, warnings } = guardWith();
    for (const local of [...LOOPBACK_SOCKETS, '10.0.0.5', undefined]) {
      for (const host of ['mcp.example.com', 'my-svc.default.svc', 'localhost', '10.9.9.9']) {
        expect(guard(req({ host }, local))).toBeUndefined();
      }
    }
    // Malformed or missing Host from a non-browser client: served as before.
    expect(guard(req({ host: 'evil@localhost' }, '127.0.0.1'))).toBeUndefined();
    expect(guard(req({}, '127.0.0.1'))).toBeUndefined();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/allowedHosts/);
    // Never echoes the attacker-controlled Host.
    expect(warnings[0]).not.toContain('mcp.example.com');
  });

  it('serves genuine cross-origin browser clients when no allowedOrigins is set', () => {
    const { guard } = guardWith();
    for (const local of ['127.0.0.1', '10.0.0.5']) {
      expect(
        guard(req({ host: 'localhost:3001', origin: 'https://inspector.example.com' }, local)),
      ).toBeUndefined();
      expect(
        guard(req({ host: 'mcp.example.com', origin: 'chrome-extension://abcdef' }, local)),
      ).toBeUndefined();
      // Cross-site navigation without Origin.
      expect(
        guard(req({ host: 'mcp.example.com', 'sec-fetch-site': 'cross-site' }, local)),
      ).toBeUndefined();
    }
  });

  it('serves same-origin browser pages on recognized hosts', () => {
    const { guard, warnings } = guardWith({ resourceUrls: ['https://mcp.example.com/mcp'] });
    for (const local of LOOPBACK_SOCKETS) {
      expect(guard(rebinding('localhost:3001', local))).toBeUndefined();
      expect(guard(rebinding('127.0.0.1:3001', local))).toBeUndefined();
      expect(guard(rebinding('[::1]:3001', local))).toBeUndefined();
      expect(guard(rebinding('mcp.example.com', local))).toBeUndefined();
    }
    expect(guard(rebinding('10.0.0.5:3001', '10.0.0.5'))).toBeUndefined();
    expect(guard(rebinding('10.0.0.5:3001', '::ffff:10.0.0.5'))).toBeUndefined();
    expect(guard(rebinding('[2001:db8::5]:3001', '2001:db8:0:0:0:0:0:5'))).toBeUndefined();
    expect(warnings).toEqual([]);
  });

  it('refuses the localhost DNS-rebinding attack on every loopback socket form', () => {
    const { guard } = guardWith();
    for (const local of LOOPBACK_SOCKETS) {
      const rejected = guard(rebinding('attacker.example:3001', local));
      expect(rejected?.status).toBe(403);
      expect(rejected?.message).toMatch(/allowedHosts/);
      // A name that merely contains "localhost" is still foreign.
      expect(guard(rebinding('localhost.attacker.example', local))?.status).toBe(403);
      // Browser signalled only by Fetch Metadata (no Origin on a same-origin GET).
      expect(
        guard(req({ host: 'attacker.example', 'sec-fetch-site': 'same-origin' }, local))?.status,
      ).toBe(403);
      // Node's fetch (undici) sends only `sec-fetch-mode: cors`: not a browser, served.
      expect(guard(req({ host: 'mcp.example.com', 'sec-fetch-mode': 'cors' }, local))).toBe(
        undefined,
      );
      // Origin host == Host without Fetch Metadata (older browsers).
      expect(
        guard(req({ host: 'attacker.example:3001', origin: 'http://attacker.example:3001' }, local))
          ?.status,
      ).toBe(403);
    }
  });

  it('serves same-origin browsers for unknown hosts on non-loopback sockets, warning once', () => {
    const { guard, warnings } = guardWith();
    for (const local of ['10.0.0.5', '::ffff:10.0.0.5', '2001:db8::5', undefined]) {
      expect(guard(rebinding('mcp.example.com', local))).toBeUndefined();
    }
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/DNS rebinding/);
  });

  it('serves a null Origin like any cross-origin client when no allowedOrigins is set', () => {
    const { guard, warnings } = guardWith();
    // Sandboxed iframes and file: pages talking to a local MCP server (as before the guard).
    for (const local of [...LOOPBACK_SOCKETS, '10.0.0.5', undefined]) {
      expect(guard(req({ host: 'localhost:3001', origin: 'null' }, local))).toBeUndefined();
      expect(guard(req({ host: '127.0.0.1', origin: ' NULL ' }, local))).toBeUndefined();
    }
    expect(guard(req({ host: 'mcp.example.com', origin: 'null' }, '10.0.0.5'))).toBeUndefined();
    expect(warnings).toEqual([]);
  });

  it('treats *.localhost and trailing-dot loopback names as loopback (RFC 6761)', () => {
    const { guard, warnings } = guardWith();
    for (const local of LOOPBACK_SOCKETS) {
      for (const host of [
        'app.localhost:3001',
        'a.b.localhost',
        'localhost.:3001',
        'x.localhost.',
      ]) {
        expect(guard(rebinding(host, local))).toBeUndefined();
        expect(guard(req({ host }, local))).toBeUndefined();
      }
      // Lookalikes stay foreign: the rebinding attack is still refused.
      for (const host of ['localhost.attacker.example', 'evillocalhost', 'localhost.evil.']) {
        expect(guard(rebinding(host, local))?.status).toBe(403);
      }
    }
    // A loopback name reaching a non-loopback socket is still not recognized under 'strict'.
    const strict = guardWith({ hostCheck: 'strict' }).guard;
    expect(strict(req({ host: 'app.localhost' }, '127.0.0.1'))).toBeUndefined();
    expect(strict(req({ host: 'app.localhost' }, '10.0.0.5'))?.status).toBe(403);
    expect(warnings).toEqual([]);
  });

  it('refuses repeated Origin headers', () => {
    const { guard } = guardWith();
    expect(guard(req({ host: 'localhost', origin: ['http://localhost', 'x'] }))?.status).toBe(403);
  });

  it('never fails a request because the warning sink throws', () => {
    const guard = createMcpRequestGuard({
      onWarning: () => {
        throw new Error('logger down');
      },
    });
    expect(guard(req({ host: 'mcp.example.com' }, '10.0.0.5'))).toBeUndefined();
  });

  it('defaults the warning sink to console.warn', () => {
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      createMcpRequestGuard()(req({ host: 'mcp.example.com' }, '10.0.0.5'));
      expect(spy).toHaveBeenCalledOnce();
    } finally {
      spy.mockRestore();
    }
  });
});

describe('createMcpRequestGuard — explicit configuration (strict)', () => {
  it('enforces allowedHosts for every request, browser or not', () => {
    const { guard } = guardWith({ allowedHosts: ['mcp.example.com', 'api.example.com:8443'] });
    expect(guard(req({ host: 'mcp.example.com:9999' }, '10.0.0.5'))).toBeUndefined();
    expect(guard(req({ host: 'api.example.com:8443' }, '10.0.0.5'))).toBeUndefined();
    expect(guard(req({ host: 'api.example.com' }, '10.0.0.5'))?.status).toBe(403);
    expect(guard(req({ host: 'other.example.com' }, '10.0.0.5'))?.status).toBe(403);
    // An explicit list replaces the loopback / IP defaults.
    expect(guard(req({ host: 'localhost' }, '127.0.0.1'))?.status).toBe(403);
    expect(guard(req({ host: '10.0.0.5' }, '10.0.0.5'))?.status).toBe(403);
    // Malformed or missing Host.
    expect(guard(req({ host: 'evil@mcp.example.com' }))?.status).toBe(403);
    expect(guard(req({}))?.status).toBe(403);
  });

  it('matches *.domain wildcards on subdomains only, with an optional port', () => {
    const { guard } = guardWith({ allowedHosts: ['*.example.com', '*.svc.local:8080'] });
    expect(guard(req({ host: 'mcp.example.com' }))).toBeUndefined();
    expect(guard(req({ host: 'a.b.example.com:443' }))).toBeUndefined();
    expect(guard(req({ host: 'example.com' }))?.status).toBe(403);
    expect(guard(req({ host: 'evilexample.com' }))?.status).toBe(403);
    expect(guard(req({ host: 'example.com.attacker.example' }))?.status).toBe(403);
    expect(guard(req({ host: 'mcp.svc.local:8080' }))).toBeUndefined();
    expect(guard(req({ host: 'mcp.svc.local:9090' }))?.status).toBe(403);
  });

  it('rejects a bare * and other malformed wildcards', () => {
    for (const entry of ['*', '*.', '*.*.com', 'mcp.*.com', '*.10.0.0.5', 'a*b.com']) {
      expect(() => createMcpRequestGuard({ allowedHosts: [entry] })).toThrow(
        /Invalid MCP host\/origin options/,
      );
    }
  });

  it("hostCheck 'strict' refuses unrecognized hosts for non-browser clients too", () => {
    const { guard } = guardWith({
      hostCheck: 'strict',
      resourceUrls: ['https://mcp.example.com/mcp', 'http://alt.example.com:8080/mcp'],
    });
    for (const local of ['10.0.0.5', '127.0.0.1', undefined]) {
      expect(guard(req({ host: 'mcp.example.com' }, local))).toBeUndefined();
      expect(guard(req({ host: 'mcp.example.com:443' }, local))).toBeUndefined();
      expect(guard(req({ host: 'alt.example.com:8080' }, local))).toBeUndefined();
      expect(guard(req({ host: 'alt.example.com:9090' }, local))?.status).toBe(403);
      expect(guard(req({ host: 'attacker.example' }, local))?.message).toMatch(/allowedHosts/);
    }
    // Direct IP access only for the address the request arrived on; loopback names only on loopback.
    expect(guard(req({ host: '10.0.0.5:3001' }, '10.0.0.5'))).toBeUndefined();
    expect(guard(req({ host: '10.0.0.6:3001' }, '10.0.0.5'))?.status).toBe(403);
    expect(guard(req({ host: 'localhost:3001' }, '10.0.0.5'))?.status).toBe(403);
    expect(guard(req({ host: 'localhost' }))).toBeUndefined();
  });

  it('enforces allowedOrigins when set (cross-origin and null refused)', () => {
    const { guard } = guardWith({ allowedOrigins: ['https://inspector.example.com'] });
    const send = (origin: string, local = '10.0.0.5') =>
      guard(req({ host: 'mcp.example.com', origin }, local))?.status;
    expect(send('https://evil.example')).toBe(403);
    expect(send('null')).toBe(403);
    expect(send('null', '127.0.0.1')).toBe(403);
    expect(send('https://inspector.example.com')).toBeUndefined();
    // Same origin is always allowed.
    expect(send('https://mcp.example.com')).toBeUndefined();
  });

  it("allows Origin: null only through an explicit 'null' allowedOrigins entry", () => {
    const { guard } = guardWith({ allowedOrigins: ['null', 'https://inspector.example.com'] });
    for (const local of ['127.0.0.1', '10.0.0.5']) {
      expect(guard(req({ host: 'localhost', origin: 'null' }, local))).toBeUndefined();
      expect(guard(req({ host: 'localhost', origin: 'https://evil.example' }, local))?.status).toBe(
        403,
      );
    }
    // Allowing null does not weaken the rebinding check.
    expect(guard(rebinding('attacker.example', '127.0.0.1'))?.status).toBe(403);
    expect(() => createMcpRequestGuard({ allowedOrigins: ['NULL'] })).not.toThrow();
  });

  it('still refuses the rebinding attack on loopback when only allowedOrigins is set', () => {
    const { guard } = guardWith({ allowedOrigins: ['https://inspector.example.com'] });
    expect(guard(rebinding('attacker.example', '127.0.0.1'))?.status).toBe(403);
  });

  it('reads HTTP/2 :authority', () => {
    const { guard } = guardWith({ allowedHosts: ['mcp.example.com'] });
    expect(guard(req({ ':authority': 'mcp.example.com' }))).toBeUndefined();
    expect(guard(req({ ':authority': 'evil.example' }))?.status).toBe(403);
  });

  it('validates options with Zod and fails with a structured error', () => {
    expect(() => createMcpRequestGuard({ allowedHosts: ['a b'] })).toThrow(
      /Invalid MCP host\/origin options/,
    );
    expect(() => createMcpRequestGuard({ allowedOrigins: ['ftp://files.example'] })).toThrow(
      /Invalid MCP host\/origin options/,
    );
    expect(() =>
      createMcpRequestGuard({ allowedOrigins: ['https://app.example.com'] }),
    ).not.toThrow();
    // An empty allowlist is a mistake, never "unset".
    expect(() => createMcpRequestGuard({ allowedHosts: [] })).toThrow(
      /Invalid MCP host\/origin options/,
    );
    expect(() => createMcpRequestGuard({ resourceUrls: ['not a url'] })).toThrow(
      /Invalid MCP host\/origin options/,
    );
    expect(() => createMcpRequestGuard({ hostCheck: 'loose' as never })).toThrow(
      /Invalid MCP host\/origin options/,
    );
  });
});
