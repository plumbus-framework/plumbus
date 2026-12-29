// MCP authentication is validated before importing app resources or opening connections.
import { z } from 'zod';
import { type AuthAdapter, createJwtAdapter } from '../auth/index.js';
import { loadAppConfig } from '../config/index.js';
import { createErrorService } from '../errors/index.js';
import { discoverRuntimeResources } from '../runtime/bootstrap.js';
import { loadServerExtensions } from '../runtime/load-extensions.js';
import { buildResourceContext, type ResourceContext } from '../runtime/resource-context.js';
import type { McpServerIdentityConfig, PlumbusConfig } from '../types/config.js';
import { warn } from './utils.js';

export type McpServeContext = ResourceContext & {
  /** `mcpServer` export of app/server.ts — the MCP server identity, if any. */
  mcpServer?: McpServerIdentityConfig;
};

async function resolveMcpServeAuthAdapter(
  config: PlumbusConfig,
  reportWarning: (message: string) => void,
): Promise<AuthAdapter> {
  if (config.mcp?.agents && Object.keys(config.mcp.agents).length > 0) {
    const { createMcpAuthAdapter } = await import('@plumbus/mcp');
    return createMcpAuthAdapter({
      agents: config.mcp.agents,
      envToken: process.env.PLUMBUS_MCP_TOKEN,
    });
  }
  const secret = config.auth.secret;
  const isDevelopmentPlaceholder = [
    'development-secret',
    'development-secret-placeholder-32chars-min',
  ].includes(secret?.trim() ?? '');
  if (config.environment === 'development' && !secret) {
    reportWarning(
      'MCP authentication is not configured — development requests will be anonymous and only `access.public: true` capabilities will be callable. Configure mcp.agents or AUTH_SECRET for authenticated access. See docs/mcp/agent-authentication.md.',
    );
    return { authenticate: async () => null };
  }

  const validatedSecret = z
    .string()
    .refine((value) => value.trim().length >= 32 && !isDevelopmentPlaceholder)
    .safeParse(secret);
  if (!validatedSecret.success) {
    throw createErrorService().validation(
      'MCP serve requires mcp.agents or an explicit AUTH_SECRET of at least 32 non-padding characters; development placeholder secrets are not accepted. Anonymous access is available only in development.',
    );
  }

  reportWarning(
    'mcp.agents is not configured — MCP Bearer tokens will be verified using auth.secret (AUTH_SECRET). See docs/mcp/agent-authentication.md.',
  );
  return createJwtAdapter({
    secret: validatedSecret.data,
    issuer: config.auth.issuer,
    audience: config.auth.audience,
  });
}

export async function buildMcpServeContext({ stdio = true } = {}): Promise<McpServeContext> {
  const config = await loadAppConfig();
  // Reject unsafe auth configuration before discovery or opening DB/queue connections.
  const authAdapter = await resolveMcpServeAuthAdapter(config, stdio ? console.warn : warn);
  const resources = await discoverRuntimeResources();

  const extensions = await loadServerExtensions(undefined, resources.decisions);
  const context = await buildResourceContext({
    config,
    resources,
    extensions,
    authAdapter,
    component: 'mcp-capability',
    stderrOnly: stdio,
    openQueues: true,
    enableFlows: true,
  });
  return extensions.mcpServer !== undefined
    ? { ...context, mcpServer: extensions.mcpServer }
    : context;
}
