import type { Readable, Writable } from 'node:stream';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { CreateMcpServerOptions } from '../server.js';
import type { McpServerConfig } from '../types.js';

/** Streams to serve on; default `process.stdin` / `process.stdout`. */
interface StdioStreams {
  stdin?: Readable;
  stdout?: Writable;
}

/** Serve a prebuilt server (its identity and instructions are already fixed). */
export interface StartStdioServerWithServer extends StdioStreams {
  server: Server;
}

/**
 * Build the server from `config` for the stdio principal (whatever the auth adapter
 * resolves without a header, e.g. `PLUMBUS_MCP_TOKEN`), so a per-caller
 * `config.server.instructions` function is resolved for it.
 */
export interface StartStdioServerWithConfig extends StdioStreams {
  config: McpServerConfig;
  /** Same as the `createMcpServer` options; `name` / `version` win over `config.server`. */
  serverOptions?: CreateMcpServerOptions;
}

export type StartStdioServerOptions = StartStdioServerWithServer | StartStdioServerWithConfig;

export async function startStdioServer(
  options: StartStdioServerOptions,
): Promise<StdioServerTransport> {
  let server: Server;
  if ('server' in options) {
    server = options.server;
  } else {
    const { createMcpServerForCaller, resolveConnectionPrincipal } = await import('../server.js');
    const auth = await resolveConnectionPrincipal(options.config);
    server = await createMcpServerForCaller(options.config, auth, options.serverOptions);
  }
  const transport = new StdioServerTransport(options.stdin, options.stdout);
  await server.connect(transport);
  return transport;
}
