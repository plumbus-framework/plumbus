// Type-only stand-in for `@plumbus/mcp`. Used via the `paths` mapping in
// plumbus-core/tsconfig.json so that `await import('@plumbus/mcp')` calls in
// our CLI typecheck against this file instead of resolving to the real
// workspace package — resolving to the real package pulls plumbus-core's own
// `dist/*.d.ts` into the input set through its `@plumbus/core` re-imports and
// triggers TS5055 on emit.
//
// Keep this in sync with @plumbus/mcp's actual public surface
// (packages/mcp/src/index.ts); out-of-sync signatures will quietly miscompile
// our CLI bridge.
//
// Relative imports below (not `@plumbus/core`) for the same reason.
import type { AuthAdapter } from '../auth/adapter.js';
import type { CapabilityRegistry } from '../execution/capability-registry.js';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { AuthContext } from '../types/security.js';
import type { ContextDependencies } from '../execution/context-factory.js';
import type { EventQueue } from '../events/queue.js';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { FastifyInstance } from 'fastify';
import type { McpAgentConfig, McpServerIdentityConfig } from '../types/config.js';
import type { CapabilityContract } from '../types/capability.js';
import type { IdempotencyStore } from '../idempotency/index.js';

// ── Auth ──────────────────────────────────────────────────────────────

export interface McpAuthAdapterConfig {
  agents: Record<string, McpAgentConfig>;
  envToken?: string;
}

export declare function createMcpAuthAdapter(config: McpAuthAdapterConfig): AuthAdapter;

export declare function parseBearerToken(authorizationHeader: string | undefined): string | null;

export declare function resolveMcpAgentToken(
  authorizationHeader: string | undefined,
  agents: Record<string, McpAgentConfig>,
  envToken?: string,
): string | null;

// ── Server ────────────────────────────────────────────────────────────

export interface McpServerConfig {
  registry: CapabilityRegistry;
  db: PostgresJsDatabase;
  authAdapter: AuthAdapter;
  createDependencies: (
    auth: AuthContext,
    options?: { bypassTenantScope?: boolean },
  ) => ContextDependencies;
  onCapabilityError?: (info: {
    capabilityName: string;
    domain: string;
    errorCode: string;
    errorMessage: string;
    metadata?: Record<string, unknown>;
    userId?: string;
    tenantId?: string;
  }) => void | Promise<void>;
  requestTimeoutMs?: number;
  jobQueue?: EventQueue;
  /** Max elements in `tools/call` arguments (mcp 0.7.1+). Default 100 000; `Infinity` disables. */
  maxToolInputElements?: number;
  /** Hide / refuse tools per caller after the access policy (mcp 0.7.2+; see docs/mcp/transports.md). */
  isToolAvailable?: (cap: CapabilityContract, auth: AuthContext) => boolean | Promise<boolean>;
  /** Store for idempotent tool calls (mcp 0.7.2+). Default: in-memory per config. */
  idempotencyStore?: IdempotencyStore;
  structuredOutput?: boolean;
  /** Server identity + (per-caller) instructions sent in `initialize` on every transport (mcp 0.7.2+). */
  server?: McpServerIdentityConfig;
}

/** OAuth protected-resource settings for the HTTP transport (mcp 0.7.2+; see docs/mcp/oauth.md). */
export interface McpOAuthOptions {
  resource: string;
  authorizationServers: string[];
  scopesSupported?: string[];
  requiredScopes?: string[];
  resourceDocumentation?: string;
}

export declare function createMcpJobCompletionSync(
  deps: ContextDependencies | ((tenantId?: string) => ContextDependencies),
): (
  jobId: string,
  result: 'completed' | 'failed',
  payload?: unknown,
  error?: unknown,
  tenantId?: string | null,
) => Promise<void>;

export interface CreateMcpServerOptions {
  name?: string;
  version?: string;
  /** mcp 0.7.2+. */
  instructions?: string;
}

export declare function createMcpServer(
  config: McpServerConfig,
  options?: CreateMcpServerOptions,
): Server;

/**
 * mcp 0.7.2+ only — `undefined` on older 0.7.x, so callers must feature-detect it
 * (`plumbus mcp serve --stdio` falls back to `createMcpServer` + `{ server }`).
 */
export declare const createMcpServerForCaller:
  | ((
      config: McpServerConfig,
      auth: AuthContext,
      options?: CreateMcpServerOptions,
    ) => Promise<Server>)
  | undefined;

// ── Transports ────────────────────────────────────────────────────────

/** `{ config }` needs mcp 0.7.2+ (detect via `createMcpServerForCaller`); `{ server }` works on every 0.7.x. */
export declare function startStdioServer(
  options: { server: Server } | { config: McpServerConfig; serverOptions?: CreateMcpServerOptions },
): Promise<unknown>;

export interface StartHttpServerOptions {
  config: McpServerConfig;
  port?: number;
  host?: string;
  mcpPath?: string;
  /** MCP route body limit and SDK transport limit, in bytes (mcp 0.7.1+). */
  maxRequestBodySize?: number;
  /** OAuth protected-resource settings (mcp 0.7.2+; see docs/mcp/oauth.md). */
  oauth?: McpOAuthOptions;
}

export declare function startHttpServer(
  options: StartHttpServerOptions,
): Promise<{ app: FastifyInstance; close: () => Promise<void> }>;

export interface RegisterMcpOnFastifyOptions {
  path?: string;
  discoveryPath?: string;
  stateless?: boolean;
  requireDiscoveryAuth?: boolean;
  /** MCP route body limit and SDK transport limit, in bytes (mcp 0.7.1+). */
  maxRequestBodySize?: number;
  /** Stateful mode: close sessions idle this long (mcp 0.7.1+). Default off. */
  sessionIdleTimeoutMs?: number;
  /** OAuth protected-resource settings (mcp 0.7.2+; see docs/mcp/oauth.md). */
  oauth?: McpOAuthOptions;
}

export declare function registerMcpOnFastify(
  app: FastifyInstance,
  config: McpServerConfig,
  mcpOptions?: RegisterMcpOnFastifyOptions,
): Promise<{ server: Server; transport: StreamableHTTPServerTransport }>;
