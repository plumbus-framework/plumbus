import type { PassThrough } from 'node:stream';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ReadBuffer, serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import type { FastifyInstance } from 'fastify';
import { type RegisterMcpOnFastifyOptions, registerMcpOnFastify } from '../transports/http.js';
import type { McpServerConfig } from '../types.js';

export async function listenHttp(
  app: FastifyInstance,
  config: McpServerConfig,
  options: RegisterMcpOnFastifyOptions,
  host = '127.0.0.1',
): Promise<URL> {
  await registerMcpOnFastify(app, config, options);
  return new URL('/mcp', await app.listen({ host, port: 0 }));
}

export async function connectHttp(url: URL, token: string, name = 'http-test') {
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { authorization: token } },
  });
  const client = new Client({ name, version: '0.0.0' });
  await client.connect(transport);
  return { client, transport };
}

/** Minimal newline-delimited JSON-RPC client transport over in-process streams. */
export class StreamClientTransport implements Transport {
  onmessage?: (message: JSONRPCMessage) => void;
  onclose?: () => void;
  onerror?: (error: Error) => void;
  private readonly buffer = new ReadBuffer();

  constructor(
    private readonly toServer: PassThrough,
    private readonly fromServer: PassThrough,
  ) {}

  async start(): Promise<void> {
    this.fromServer.on('data', (chunk: Buffer) => {
      this.buffer.append(chunk);
      for (let message = this.buffer.readMessage(); message; message = this.buffer.readMessage()) {
        this.onmessage?.(message);
      }
    });
  }

  async send(message: JSONRPCMessage): Promise<void> {
    this.toServer.write(serializeMessage(message));
  }

  async close(): Promise<void> {
    this.onclose?.();
  }
}
