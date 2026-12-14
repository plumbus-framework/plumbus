import { isIPv4, isIPv6 } from 'node:net';
import { createErrorService } from '@plumbus/core/errors';
import { z } from '@plumbus/core/zod';

/**
 * DNS-rebinding and cross-origin protection for the MCP HTTP routes (Streamable HTTP path,
 * discovery and OAuth protected-resource metadata). One guard instance is shared by every
 * route so they enforce exactly the same rules. See docs/mcp/transports.md "Host and Origin
 * validation".
 *
 * Default (nothing configured): only the rebinding-shaped case is refused — a
 * browser request that is same-origin with an unrecognized `Host` arriving on a loopback
 * socket (the localhost DNS-rebinding attack). Non-browser clients and genuine cross-origin
 * browser clients — including an opaque `Origin: null`, which is cross-origin to everything
 * and gains nothing from rebinding — are served as before.
 */
export const McpHostCheck = {
  /** Refuse only browser same-origin requests with an unrecognized Host on loopback sockets. */
  Default: 'default',
  /** Refuse every request whose Host is not recognized (or not in `allowedHosts`). */
  Strict: 'strict',
} as const;
export type McpHostCheck = (typeof McpHostCheck)[keyof typeof McpHostCheck];

export interface McpRequestGuardOptions {
  /**
   * `Host` header values the MCP routes answer (at least one entry when set). When set it is
   * enforced for every request, browser or not. An entry with a port (`api.example.com:8443`)
   * must match exactly; one without (`api.example.com`) matches any port. `*.example.com`
   * matches any subdomain at any depth (not `example.com` itself); a bare `*` is invalid.
   */
  allowedHosts?: string[];
  /**
   * Public URLs this server is addressed by (for example the OAuth `resource`). Their host
   * is a recognized host when `allowedHosts` is unset. Ignored when `allowedHosts` is set.
   */
  resourceUrls?: string[];
  /**
   * Browser `Origin` values allowed besides the same origin as the request's `Host`
   * (for example `https://inspector.example.com`). When set, a request with any other
   * `Origin` is refused with 403; the opaque `Origin: null` (sandboxed frames, `file:`
   * pages) is treated like any other cross-origin value and is allowed only when the list
   * contains the entry `'null'`. When unset, cross-origin browser requests (including
   * `null`) are not refused here (CORS remains the app's job). Requests without `Origin`
   * are never affected.
   */
  allowedOrigins?: string[];
  /**
   * `'strict'` refuses every request (browser or not) whose `Host` is not recognized when
   * `allowedHosts` is unset. Default `'default'` (see the module doc).
   */
  hostCheck?: McpHostCheck;
  /**
   * Receives the one-time warnings (unrecognized Host served by default). Default
   * `console.warn`.
   */
  onWarning?: (message: string) => void;
}

interface ParsedHost {
  hostname: string;
  port: string;
}

/** An allowlist entry: an exact host name, or a `*.suffix` wildcard (any subdomain). */
interface HostPattern extends ParsedHost {
  wildcard: boolean;
}

/** Parse a `Host` header value (`name[:port]`, IPv6 in brackets); `undefined` when malformed. */
function parseHost(value: string): ParsedHost | undefined {
  const trimmed = value.trim().toLowerCase();
  if (trimmed === '' || !URL.canParse(`http://${trimmed}`)) return undefined;
  const url = new URL(`http://${trimmed}`);
  // Reject userinfo, paths, queries and fragments smuggled into Host.
  if (url.username !== '' || url.password !== '' || url.pathname !== '/') return undefined;
  if (url.search !== '' || url.hash !== '') return undefined;
  if (trimmed === url.hostname) return { hostname: url.hostname, port: '' };
  // Keep the port as written (`URL` drops a default `:80`), digits only.
  const port = trimmed.startsWith(`${url.hostname}:`) ? trimmed.slice(url.hostname.length + 1) : '';
  if (!/^\d{1,5}$/.test(port)) return undefined;
  return { hostname: url.hostname, port: String(Number(port)) };
}

/** Whether a parsed `Host` hostname is an IP literal (IPv4 or bracketed IPv6). */
function isIpLiteral(hostname: string): boolean {
  return isIPv4(hostname) || (hostname.startsWith('[') && hostname.endsWith(']'));
}

/** Parse an allowlist entry; `*.suffix[:port]` is a wildcard over DNS names only. */
function parseHostPattern(value: string): HostPattern | undefined {
  const trimmed = value.trim();
  if (trimmed.startsWith('*.')) {
    const rest = parseHost(trimmed.slice(2));
    if (!rest || isIpLiteral(rest.hostname) || rest.hostname.includes('*')) return undefined;
    return { ...rest, wildcard: true };
  }
  const exact = parseHost(trimmed);
  if (!exact || exact.hostname.includes('*')) return undefined;
  return { ...exact, wildcard: false };
}

/** Parse an `Origin` value to scheme + host + effective port; `undefined` when not http(s). */
function parseOrigin(value: string): { hostname: string; port: string } | undefined {
  if (!URL.canParse(value)) return undefined;
  const url = new URL(value);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
  return { hostname: url.hostname, port: url.port || (url.protocol === 'https:' ? '443' : '80') };
}

/**
 * Loopback names: `localhost` and any `*.localhost` name (RFC 6761 §6.3: browsers resolve
 * them to loopback themselves, so DNS cannot rebind them), with or without the trailing
 * root dot, plus `127.0.0.0/8` and `[::1]`.
 */
function isLoopbackHostname(hostname: string): boolean {
  const name = hostname.endsWith('.') ? hostname.slice(0, -1) : hostname;
  if (name === 'localhost' || name.endsWith('.localhost') || name === '[::1]') return true;
  return isIPv4(name) && name.startsWith('127.');
}

/**
 * Canonical form of a socket address as it appears as a URL hostname: IPv4 dotted quad
 * (IPv4-mapped IPv6 unwrapped), or bracketed, compressed IPv6. `undefined` when not an IP.
 * An IPv6 zone (`%eth0`) is dropped: Host headers cannot carry one.
 */
function canonicalIp(address: string | undefined): string | undefined {
  if (!address) return undefined;
  if (isIPv4(address)) return address;
  const lower = address.toLowerCase().replace(/%.*$/, '');
  if (!isIPv6(lower)) return undefined;
  const mapped = lower.startsWith('::ffff:') ? lower.slice('::ffff:'.length) : undefined;
  if (mapped !== undefined && isIPv4(mapped)) return mapped;
  return URL.canParse(`http://[${lower}]`) ? new URL(`http://[${lower}]`).hostname : undefined;
}

/** Whether a {@link canonicalIp} value is a loopback address (the server answers on loopback). */
function isLoopbackIp(ip: string): boolean {
  return ip === '[::1]' || (isIPv4(ip) && ip.startsWith('127.'));
}

/** Whether a listening socket address (e.g. `server.address().address`) is a loopback address. */
export function isLoopbackListenAddress(address: string | undefined): boolean {
  const ip = canonicalIp(address);
  return ip !== undefined && isLoopbackIp(ip);
}

const hostEntry = z
  .string()
  .refine(
    (value) => parseHostPattern(value) !== undefined,
    'must be a host name, host:port, or *.domain wildcard (a bare * is not allowed)',
  );
/** The serialization of an opaque origin (sandboxed frames, `file:` pages, some redirects). */
const NULL_ORIGIN = 'null';

const originEntry = z
  .string()
  .refine(
    (value) =>
      value.trim().toLowerCase() === NULL_ORIGIN ||
      (parseOrigin(value) !== undefined && new URL(value).origin === value.toLowerCase()),
    "must be an http(s) origin such as https://app.example.com (no path or trailing slash), or 'null'",
  );

const resourceUrlEntry = z
  .string()
  .refine(
    (value) => parseOrigin(value) !== undefined,
    'must be an absolute http(s) URL such as https://mcp.example.com/mcp',
  );

export const mcpRequestGuardOptionsSchema = z
  .object({
    // An empty list is a configuration mistake, not "unset": it must not silently fall
    // back to the default.
    allowedHosts: z.array(hostEntry).min(1, 'must list at least one host').optional(),
    allowedOrigins: z.array(originEntry).optional(),
    resourceUrls: z.array(resourceUrlEntry).optional(),
    hostCheck: z.enum([McpHostCheck.Default, McpHostCheck.Strict]).optional(),
  })
  .strict();

/**
 * Feature marker for callers (the `plumbus` CLI) that must know the installed runtime
 * enforces this guard and the `allowedHosts` / `allowedOrigins` / `maxSessionsPerPrincipal`
 * options (and reads their `PLUMBUS_MCP_*` environment variables). `3` adds
 * `filterAnonymousDiscovery`.
 */
export const MCP_REQUEST_GUARD_VERSION = 3;

/** Message for a Host refused because it was not recognized and no `allowedHosts` match. */
export const MCP_HOST_NOT_CONFIGURED_MESSAGE =
  'Forbidden: Host not allowed. A browser page addressed this server by a name it does not ' +
  'know (DNS rebinding protection). If a reverse proxy forwards a public Host, list it in ' +
  'allowedHosts (CLI: --allowed-host or PLUMBUS_MCP_ALLOWED_HOSTS)';

/** Minimal request view the guard needs (a Fastify request satisfies it). */
export interface GuardedRequest {
  headers: Record<string, string | string[] | undefined>;
  socket?: { localAddress?: string };
}

export interface McpRequestRejection {
  status: 403;
  message: string;
}

export type McpRequestGuard = (request: GuardedRequest) => McpRequestRejection | undefined;

function headerValue(request: GuardedRequest, name: string): string | undefined {
  const value = request.headers[name];
  return typeof value === 'string' ? value : undefined;
}

const HOST_FORBIDDEN: McpRequestRejection = { status: 403, message: 'Forbidden: Host not allowed' };
const ORIGIN_FORBIDDEN: McpRequestRejection = {
  status: 403,
  message: 'Forbidden: Origin not allowed',
};

/**
 * Build the Host/Origin guard. Options are validated with Zod; invalid entries fail
 * registration with a structured validation error.
 */
export function createMcpRequestGuard(raw: McpRequestGuardOptions = {}): McpRequestGuard {
  const { onWarning, ...rest } = raw;
  const parsed = mcpRequestGuardOptionsSchema.safeParse(rest);
  if (!parsed.success) {
    throw createErrorService().validation('Invalid MCP host/origin options', {
      issues: parsed.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    });
  }
  const allowedHosts = parsed.data.allowedHosts?.flatMap((entry) => parseHostPattern(entry) ?? []);
  const allowedOrigins = new Set(parsed.data.allowedOrigins?.map((o) => o.trim().toLowerCase()));
  const strict = parsed.data.hostCheck === McpHostCheck.Strict;
  // Resource hosts behave like allowlist entries: an explicit port must match, a default
  // one (`https://mcp.example.com/mcp`) matches any port (a TLS proxy forwards no port).
  const resourceHosts: HostPattern[] = (parsed.data.resourceUrls ?? []).map((value) => {
    const url = new URL(value);
    return { hostname: url.hostname, port: url.port, wildcard: false };
  });

  const warn = onWarning ?? ((message: string) => console.warn(message));
  const warned = new Set<string>();
  /** Warn once per kind; never echoes request values (they are attacker-controlled). */
  const warnOnce = (kind: string, message: string): void => {
    if (warned.has(kind)) return;
    warned.add(kind);
    try {
      warn(`[plumbus:mcp] ${message}`);
    } catch {
      /* a throwing logger must not fail the request */
    }
  };

  const matches = (entries: readonly HostPattern[], host: ParsedHost): boolean =>
    entries.some((entry) => {
      if (entry.port !== '' && entry.port !== host.port) return false;
      if (!entry.wildcard) return entry.hostname === host.hostname;
      return host.hostname.endsWith(`.${entry.hostname}`);
    });

  /**
   * Hosts this server knows without configuration: loopback names on a loopback socket (or
   * one without a local IP), the configured resource hosts, and IP literals. In strict mode
   * only an IP literal equal to the socket's local address (direct IP access) counts; by
   * default every IP literal does, because an IP-literal Host cannot be DNS rebinding (that
   * needs an attacker-controlled name).
   */
  const isRecognizedHost = (
    host: ParsedHost,
    local: string | undefined,
    strictIp: boolean,
  ): boolean => {
    if (matches(resourceHosts, host)) return true;
    if (isLoopbackHostname(host.hostname)) return local === undefined || isLoopbackIp(local);
    if (!isIpLiteral(host.hostname)) return false;
    if (!strictIp) return true;
    const named = canonicalIp(host.hostname.replace(/^\[|\]$/g, ''));
    return local !== undefined && named === local;
  };

  return (request) => {
    // HTTP/2 carries the host in `:authority`.
    const hostHeader = headerValue(request, 'host') ?? headerValue(request, ':authority');
    const host = hostHeader !== undefined ? parseHost(hostHeader) : undefined;
    const local = canonicalIp(request.socket?.localAddress);
    const loopbackSocket = local !== undefined && isLoopbackIp(local);

    // ── Explicit Host policy: enforced for every request ──
    if (allowedHosts !== undefined) {
      if (!host || !matches(allowedHosts, host)) return HOST_FORBIDDEN;
    } else if (strict) {
      if (!host || !isRecognizedHost(host, local, true)) {
        return { status: 403, message: MCP_HOST_NOT_CONFIGURED_MESSAGE };
      }
    }
    const hostTrusted =
      allowedHosts !== undefined || (host !== undefined && isRecognizedHost(host, local, strict));

    // ── Origin ──
    const originHeader = request.headers.origin;
    const fetchSite = headerValue(request, 'sec-fetch-site')?.toLowerCase();
    let sameOriginBrowser: boolean;
    if (originHeader !== undefined) {
      if (typeof originHeader !== 'string') return ORIGIN_FORBIDDEN;
      if (originHeader.trim().toLowerCase() === NULL_ORIGIN) {
        // Opaque origin (sandboxed frames, file: pages, some redirects): cross-origin to
        // everything, so a rebound name gains nothing. Same rule as any cross-origin value.
        if (allowedOrigins.size === 0 || allowedOrigins.has(NULL_ORIGIN)) return undefined;
        return ORIGIN_FORBIDDEN;
      }
      if (allowedOrigins.has(originHeader.toLowerCase())) return undefined;
      const origin = parseOrigin(originHeader);
      sameOriginBrowser =
        origin !== undefined &&
        host !== undefined &&
        origin.hostname === host.hostname &&
        (host.port === ''
          ? origin.port === '80' || origin.port === '443'
          : origin.port === host.port);
      // A genuine cross-origin client: refused only when an Origin allowlist is configured.
      if (!sameOriginBrowser) return allowedOrigins.size > 0 ? ORIGIN_FORBIDDEN : undefined;
    } else if (fetchSite === 'cross-site' || fetchSite === 'same-site') {
      // A cross-origin browser request without Origin (e.g. a navigation): nothing to check.
      return undefined;
    } else {
      // `same-origin` / `none`: a browser of the Host's own origin. Browsers that send
      // Sec-Fetch-Mode always send Sec-Fetch-Site; Node's fetch (undici) sends only
      // `sec-fetch-mode: cors`, so Sec-Fetch-Mode alone is not a browser signal.
      sameOriginBrowser = fetchSite === 'same-origin' || fetchSite === 'none';
    }

    if (hostTrusted) return undefined;

    if (!sameOriginBrowser) {
      // Not a browser: DNS rebinding cannot reach it. Served as before.
      warnOnce(
        'unrecognized-host',
        'Served a request whose Host is not a loopback name, this server’s IP or the OAuth ' +
          'resource host. Set allowedHosts (or PLUMBUS_MCP_ALLOWED_HOSTS) to the names clients ' +
          "use, or hostCheck: 'strict', to refuse other names.",
      );
      return undefined;
    }
    // Same-origin browser request for a name this server does not know.
    if (loopbackSocket) return { status: 403, message: MCP_HOST_NOT_CONFIGURED_MESSAGE };
    warnOnce(
      'unrecognized-browser-host',
      'Served a same-origin browser request for a Host this server does not recognize on a ' +
        'non-loopback interface. If that name is not yours this is DNS rebinding: set ' +
        "allowedHosts (or PLUMBUS_MCP_ALLOWED_HOSTS) or hostCheck: 'strict'.",
    );
    return undefined;
  };
}
