// ── @plumbus/mcp ──
// MCP transport layer for Plumbus capabilities.

export { createMcpAuthAdapter, type McpAuthAdapterConfig } from './auth/mcp-auth-adapter.js';
export { parseBearerToken } from './auth/parse-bearer.js';
export { resolveMcpAgentToken } from './auth/resolve-agent-token.js';
export {
  type CreateMcpServerOptions,
  createMcpServer,
  createMcpServerForCaller,
  DEFAULT_MAX_TOOL_INPUT_ELEMENTS,
  MAX_LIVE_TASKS_PER_SESSION,
} from './server.js';
export { createMcpJobCompletionSync } from './tasks/job-completion.js';
export { mcpTaskEntity, mcpTaskEntityWithSessionBinding } from './tasks/mcp-task-entity.js';
export {
  DEFAULT_EVICTED_TASK_RETENTION_MS,
  DEFAULT_MAX_SESSIONS_PER_PRINCIPAL,
  DEFAULT_SESSION_EVICTION_MIN_IDLE_MS,
  MAX_SESSION_IDLE_TIMEOUT_MS,
  type McpHttpEnvOptions,
  type RegisterMcpOnFastifyOptions,
  readMcpHttpEnv,
  registerMcpOnFastify,
  type StartHttpServerOptions,
  startHttpServer,
} from './transports/http.js';
export type { McpOAuthOptions } from './transports/oauth.js';
export {
  createMcpRequestGuard,
  type GuardedRequest,
  MCP_REQUEST_GUARD_VERSION,
  McpHostCheck,
  type McpRequestGuard,
  type McpRequestGuardOptions,
  type McpRequestRejection,
} from './transports/request-guard.js';
export {
  type StartStdioServerOptions,
  type StartStdioServerWithConfig,
  type StartStdioServerWithServer,
  startStdioServer,
} from './transports/stdio.js';
export type {
  McpBeforeToolCallInfo,
  McpServerConfig,
  McpServerIcon,
  McpServerIdentity,
  McpServerInstructions,
  McpToolCallInfo,
  ResolvedMcpDependencies,
} from './types.js';
