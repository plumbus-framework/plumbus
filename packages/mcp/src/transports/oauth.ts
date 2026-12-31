import {
  type AuthAdapter,
  type AuthContext,
  type CapabilityContract,
  evaluateAccess,
} from '@plumbus/core';
import { createErrorService } from '@plumbus/core/errors';
import { z } from '@plumbus/core/zod';
import { resolveMcpToolCapabilityCached } from '../registry-cache.js';
import { isToolAvailableFor } from '../tool-visibility.js';
import type { McpServerConfig } from '../types.js';

/**
 * OAuth 2.0 protected-resource settings for the Streamable HTTP transport
 * (MCP authorization spec 2025-11-25, RFC 9728). Plumbus validates tokens; the
 * app's authorization server issues them.
 */
export interface McpOAuthOptions {
  /**
   * Canonical URL of this MCP server as clients address it (for example
   * `https://api.example.com/mcp`). Tokens must be issued for this audience: the
   * auth adapter's `verifiesAudience` must be exactly this URL (a string, or a
   * one-element array), so tokens minted for other APIs are refused.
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
  // An adapter that also accepts other audiences would accept tokens minted for other APIs.
  if (audiences.length !== 1 || audiences[0] !== options.resource) {
    throw createErrorService().validation(
      'MCP oauth requires a dedicated auth adapter that verifies the token audience is exactly ' +
        'the MCP resource: set `audience` to the oauth `resource` URL (only that URL) on ' +
        'createJwtAdapter / createOidcAdapter, or declare `verifiesAudience` as that URL on a ' +
        'custom adapter that checks it. An adapter shared with other APIs cannot be used.',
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

/**
 * Most JSON-RPC messages one HTTP request may batch. Same bound the MCP SDK's Streamable
 * HTTP transport enforces (`MAX_BATCH_SIZE`); the Plumbus transport applies it before any
 * per-message work (scope pre-check, availability hooks) so an oversized batch costs nothing.
 */
export const MCP_MAX_BATCH_SIZE = 100;

/** Whether `body` is a JSON-RPC batch larger than {@link MCP_MAX_BATCH_SIZE}. */
export function isOversizedBatch(body: unknown): boolean {
  return Array.isArray(body) && body.length > MCP_MAX_BATCH_SIZE;
}

const toolsCallMessage = z.object({
  method: z.literal('tools/call'),
  params: z.object({ name: z.string() }).passthrough(),
});

/**
 * Scopes a tool demands of this caller, counted only when the caller could otherwise
 * call it: the tool is MCP-eligible, `isToolAvailable` allows it, and the access policy
 * passes once the tool's scopes are granted (a caller that already holds them gets them
 * listed in the challenge but not missing). Anything else (unknown, hidden by role,
 * tenant or availability, public, service account) contributes nothing, so a hidden tool
 * reaches the same `not_found` answer as an unknown one instead of revealing its scopes.
 */
async function toolScopes(
  config: Pick<McpServerConfig, 'registry' | 'isToolAvailable'>,
  cap: CapabilityContract | undefined,
  auth: AuthContext,
): Promise<readonly string[]> {
  const scopes = cap?.access?.scopes ?? [];
  if (!cap || scopes.length === 0) return [];
  // Public and listed service accounts pass without scopes: nothing to ask for.
  if (evaluateAccess(cap.access, { ...auth, scopes: [] }).allowed) return [];
  const granted: AuthContext = { ...auth, scopes: [...new Set([...auth.scopes, ...scopes])] };
  if (!evaluateAccess(cap.access, granted).allowed) return [];
  if (!(await isToolAvailableFor(config, cap, auth))) return [];
  return scopes;
}

/**
 * Scopes one HTTP request needs: `requiredScopes` plus, for each JSON-RPC
 * `tools/call` in the body (single message or batch), the scopes of a tool the caller
 * may call once it holds them (see `toolScopes`). Returns the union when the caller lacks any of
 * them, else `undefined`.
 *
 * Each distinct tool is evaluated once, so `isToolAvailable` runs at most once per tool
 * per request. Callers must refuse batches over {@link MCP_MAX_BATCH_SIZE} first (the HTTP
 * transport does); a larger batch is refused here too, before any tool is resolved.
 */
export async function missingScopeRequirement(
  oauth: ResolvedMcpOAuth,
  config: Pick<McpServerConfig, 'registry' | 'isToolAvailable'>,
  body: unknown,
  auth: AuthContext,
): Promise<string[] | undefined> {
  if (isOversizedBatch(body)) {
    throw createErrorService().validation(
      `JSON-RPC batch must not exceed ${MCP_MAX_BATCH_SIZE} messages`,
    );
  }
  const required = new Set(oauth.requiredScopes);
  const messages = Array.isArray(body) ? body : [body];
  // Public `mcp.name` or canonical name, resolved exactly as tools/call resolves it;
  // names resolving to one capability are evaluated once.
  const names = new Set<string>();
  for (const message of messages) {
    const parsed = toolsCallMessage.safeParse(message);
    if (parsed.success) names.add(parsed.data.params.name);
  }
  const caps = new Set<CapabilityContract | undefined>();
  for (const name of names) caps.add(resolveMcpToolCapabilityCached(config.registry, name));
  // Resolve distinct tools concurrently (matching tool-visibility.ts) while collecting
  // scopes in deterministic message order.
  const scopeLists = await Promise.all([...caps].map((cap) => toolScopes(config, cap, auth)));
  for (const scopes of scopeLists) {
    for (const scope of scopes) {
      required.add(scope);
    }
  }
  const all = [...required];
  const held = new Set(auth.scopes);
  return all.some((scope) => !held.has(scope)) ? all : undefined;
}
