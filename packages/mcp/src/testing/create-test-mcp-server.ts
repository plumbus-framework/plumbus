import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  type AuthContext,
  buildCapabilityRuntimeDeps,
  type CapabilityContract,
  CapabilityRegistry,
  type ContextDependencies,
} from '@plumbus/core';
import { createTestContext, type TestContextOptions } from '@plumbus/core/testing';
import { createMcpServerForCaller, resolveConnectionPrincipal } from '../server.js';
import type { McpServerConfig } from '../types.js';

export interface CreateTestMcpServerOptions extends TestContextOptions {
  /** Capabilities to register in the test server's registry. */
  capabilities: CapabilityContract<any, any>[];
  /**
   * Override the auth adapter. Default accepts any Bearer-prefixed token and
   * returns a `provider: 'mcp'` AuthContext seeded from `auth` in TestContextOptions.
   */
  authAdapter?: McpServerConfig['authAdapter'];
  onCapabilityError?: McpServerConfig['onCapabilityError'];
  /** Fail-closed pre-execution hook (see `McpServerConfig.beforeToolCall`). */
  beforeToolCall?: McpServerConfig['beforeToolCall'];
  onMcpToolCall?: McpServerConfig['onMcpToolCall'];
  requestTimeoutMs?: number;
  /** Idempotency store for tools with an idempotency policy (default: in-memory). */
  idempotencyStore?: McpServerConfig['idempotencyStore'];
  /** Server identity and instructions; instructions functions get the `auth` principal. */
  server?: McpServerConfig['server'];
  isToolAvailable?: McpServerConfig['isToolAvailable'];
  maxToolInputElements?: number;
  jobQueue?: McpServerConfig['jobQueue'];
  db?: McpServerConfig['db'];
}

export interface TestMcpServer {
  /** Pre-connected MCP client; call `client.callTool(...)` etc. */
  client: Client;
  /** Underlying MCP server (advanced — most tests don't need this). */
  server: Server;
  /** Disconnects client + server. */
  close: () => Promise<void>;
}

export async function createTestMcpServer(
  opts: CreateTestMcpServerOptions,
): Promise<TestMcpServer> {
  const registry = new CapabilityRegistry();
  for (const cap of opts.capabilities) registry.register(cap);

  const defaultAuth: McpServerConfig['authAdapter'] = {
    async authenticate(header) {
      if (header?.startsWith('Bearer ')) {
        const auth: AuthContext = {
          userId: opts.auth?.userId ?? 'test-user',
          roles: opts.auth?.roles ?? [],
          scopes: opts.auth?.scopes ?? [],
          tenantId: opts.auth?.tenantId,
          provider: 'mcp',
        };
        return auth;
      }
      if (opts.auth?.userId !== undefined) {
        return {
          userId: opts.auth.userId,
          roles: opts.auth?.roles ?? [],
          scopes: opts.auth?.scopes ?? [],
          tenantId: opts.auth?.tenantId,
          provider: opts.auth?.provider ?? 'mcp',
        };
      }
      return null;
    },
  };

  const sharedCtx = createTestContext(opts);
  const capRuntime = buildCapabilityRuntimeDeps(registry);

  const createDependencies = (
    auth: AuthContext,
    _options?: { bypassTenantScope?: boolean },
  ): ContextDependencies => {
    return {
      auth,
      data: sharedCtx.data,
      events: sharedCtx.events,
      flows: sharedCtx.flows,
      audit: sharedCtx.audit,
      logger: sharedCtx.logger,
      time: sharedCtx.time,
      config: sharedCtx.config,
      translations: sharedCtx.translations,
      ai: sharedCtx.ai,
      ...capRuntime,
    };
  };

  const config: McpServerConfig = {
    registry,
    db: opts.db ?? ({} as McpServerConfig['db']),
    authAdapter: opts.authAdapter ?? defaultAuth,
    createDependencies,
    onCapabilityError: opts.onCapabilityError,
    beforeToolCall: opts.beforeToolCall,
    onMcpToolCall: opts.onMcpToolCall,
    requestTimeoutMs: opts.requestTimeoutMs,
    idempotencyStore: opts.idempotencyStore,
    server: opts.server,
    isToolAvailable: opts.isToolAvailable,
    maxToolInputElements: opts.maxToolInputElements,
    jobQueue: opts.jobQueue,
  };
  // In-memory connections carry no headers: the principal is what the adapter resolves
  // without one (the `auth` option), as on stdio.
  const server = await createMcpServerForCaller(config, await resolveConnectionPrincipal(config));

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'plumbus-mcp-test-client', version: '0.0.0' });
  await client.connect(clientTransport);

  return {
    client,
    server,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}
