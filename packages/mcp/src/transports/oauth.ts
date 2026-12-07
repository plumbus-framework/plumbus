import type { AuthAdapter, AuthContext, CapabilityRegistry } from '@plumbus/core';
import { createErrorService } from '@plumbus/core/errors';
import { resolveMcpToolCapability } from '@plumbus/core/mcp';
import { z } from '@plumbus/core/zod';

/**
 * OAuth 2.0 protected-resource settings for the Streamable HTTP transport
 * (MCP authorization spec 2025-11-25, RFC 9728). Plumbus validates tokens; the
 * app's authorization server issues them.
 */
export interface McpOAuthOptions {
  /**
   * Canonical URL of this MCP server as clients address it (for example
   * `https://api.example.com/mcp`). Tokens must be issued for this audience: the
   * auth adapter's `verifiesAudience` must include it.
   */
  resource: string;
  /** Issuer URLs of the authorization servers that issue tokens for this resource. */
  authorizationServers: string[];
  /** Scopes advertised in the protected-resource metadata (`scopes_supported`). */
  scopesSupported?: string[];
  /** Scopes every request to the MCP path must carry; otherwise `403 insufficient_scope`. */
  requiredScopes?: string[];
  /** Human-readable documentation URL, advertised as `resource_documentation`. */
  resourceDocumentation?: string;
}

/** RFC 6749 §3.3 scope-token: printable ASCII except space, `"` and `\`. */
const scopeToken = z
  .string()
  .regex(/^[\x21\x23-\x5B\x5D-\x7E]+$/, 'must be an RFC 6749 scope token (no spaces or quotes)');

/** Parsed URL, or `undefined` when `value` is not an absolute URL. */
function parseUrl(value: string): URL | undefined {
  return URL.canParse(value) ? new URL(value) : undefined;
}

const httpUrl = z.string().refine((value) => {
  const protocol = parseUrl(value)?.protocol;
  return protocol === 'http:' || protocol === 'https:';
}, 'must be an absolute http(s) URL');

const oauthOptionsSchema = z
  .object({
    resource: httpUrl.refine((value) => !value.includes('#'), 'must not contain a fragment'),
    authorizationServers: z.array(httpUrl).min(1),
    scopesSupported: z.array(scopeToken).optional(),
    requiredScopes: z.array(scopeToken).optional(),
    resourceDocumentation: httpUrl.optional(),
  })
  .strict();

/** Validated OAuth settings plus the derived metadata URL and well-known paths. */
export interface ResolvedMcpOAuth {
  options: McpOAuthOptions;
  /** Absolute URL of the protected-resource metadata document for `resource`. */
  resourceMetadataUrl: string;
  /** Local paths the metadata document is served at. */
  metadataPaths: string[];
  requiredScopes: readonly string[];
}

const WELL_KNOWN = '/.well-known/oauth-protected-resource';

/** Strip a trailing slash so `/mcp/` and `/mcp` map to one well-known suffix. */
function suffixFor(pathname: string): string {
  return pathname.replace(/\/+$/, '');
}

/**
 * Validate `oauth` at registration and check that the auth adapter verifies the
 * token audience against `resource`. Throws a structured validation error otherwise.
 */
export function resolveMcpOAuth(
  raw: McpOAuthOptions,
  authAdapter: AuthAdapter,
  mcpPath: string,
): ResolvedMcpOAuth {
  const parsed = oauthOptionsSchema.safeParse(raw);
  if (!parsed.success) {
    throw createErrorService().validation('Invalid MCP oauth options', {
      issues: parsed.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    });
  }
  const options = parsed.data;
  const declared = authAdapter.verifiesAudience;
  const audiences: readonly string[] =
    declared === undefined ? [] : typeof declared === 'string' ? [declared] : declared;
  if (!audiences.includes(options.resource)) {
    throw createErrorService().validation(
      'MCP oauth requires an auth adapter that verifies the token audience: set `audience` to ' +
        'the oauth `resource` URL on createJwtAdapter / createOidcAdapter, or declare ' +
        '`verifiesAudience` on a custom adapter that checks it',
      { resource: options.resource, verifiesAudience: [...audiences] },
    );
  }

  const resourceUrl = new URL(options.resource);
  const resourceSuffix = suffixFor(resourceUrl.pathname);
  const resourceMetadataUrl = new URL(`${WELL_KNOWN}${resourceSuffix}`, resourceUrl.origin).href;
  const metadataPaths = [
    ...new Set([
      WELL_KNOWN,
      `${WELL_KNOWN}${suffixFor(mcpPath)}`,
      `${WELL_KNOWN}${resourceSuffix}`,
    ]),
  ];
  return {
    options,
    resourceMetadataUrl,
    metadataPaths,
    requiredScopes: options.requiredScopes ?? [],
  };
}

/** RFC 9728 protected-resource metadata document. */
export function protectedResourceMetadata(oauth: ResolvedMcpOAuth): Record<string, unknown> {
  const { options } = oauth;
  return {
    resource: options.resource,
    authorization_servers: options.authorizationServers,
    ...(options.scopesSupported !== undefined && { scopes_supported: options.scopesSupported }),
    bearer_methods_supported: ['header'],
    ...(options.resourceDocumentation !== undefined && {
      resource_documentation: options.resourceDocumentation,
    }),
  };
}

/** `WWW-Authenticate` value for a 401: `error="invalid_token"` only when a token was sent. */
export function unauthorizedChallenge(oauth: ResolvedMcpOAuth, tokenSent: boolean): string {
  const params = [`resource_metadata="${oauth.resourceMetadataUrl}"`];
  if (tokenSent) params.push('error="invalid_token"');
  return `Bearer ${params.join(', ')}`;
}

/** `WWW-Authenticate` value for a 403 naming every scope the request needs. */
export function insufficientScopeChallenge(
  oauth: ResolvedMcpOAuth,
  scopes: readonly string[],
): string {
  return `Bearer error="insufficient_scope", scope="${scopes.join(' ')}", resource_metadata="${oauth.resourceMetadataUrl}"`;
}

const toolsCallMessage = z.object({
  method: z.literal('tools/call'),
  params: z.object({ name: z.string() }).passthrough(),
});

/** Scopes a tool's access policy demands of this caller (none for public / listed service accounts). */
function toolScopes(registry: CapabilityRegistry, name: string, auth: AuthContext): string[] {
  // Public `mcp.name` or canonical name, resolved exactly as tools/call resolves it.
  const cap = resolveMcpToolCapability(registry, name);
  if (!cap) return [];
  const policy = cap.access;
  if (!policy || policy.public) return [];
  if (auth.userId !== undefined && policy.serviceAccounts?.includes(auth.userId)) return [];
  return policy.scopes ?? [];
}

/**
 * Scopes one HTTP request needs: `requiredScopes` plus, for each JSON-RPC
 * `tools/call` in the body (single message or batch), the tool policy's scopes.
 * Returns the union when the caller lacks any of them, else `undefined`.
 */
export function missingScopeRequirement(
  oauth: ResolvedMcpOAuth,
  registry: CapabilityRegistry,
  body: unknown,
  auth: AuthContext,
): string[] | undefined {
  const required = new Set(oauth.requiredScopes);
  const messages = Array.isArray(body) ? body : [body];
  for (const message of messages) {
    const parsed = toolsCallMessage.safeParse(message);
    if (!parsed.success) continue;
    for (const scope of toolScopes(registry, parsed.data.params.name, auth)) required.add(scope);
  }
  const all = [...required];
  return all.some((scope) => !auth.scopes.includes(scope)) ? all : undefined;
}
