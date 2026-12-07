import { assertPathSegment, resolveGeneratedPath } from '../scaffold-validation.js';
// ── plumbus mcp ──
// Expose MCP-exposed capabilities over stdio or HTTP.

import type { Command } from 'commander';
import { CapabilityRegistry } from '../../execution/capability-registry.js';
import { buildMcpManifest, isMcpExposed, renderSkillFile } from '../../mcp/index.js';
import { buildMcpServeContext } from '../mcp-serve-context.js';
import { discoverResources } from '../discover.js';
import * as path from 'node:path';
import { info, resolvePath, success, toKebabCase, warn, writeFile } from '../utils.js';

export interface McpServeOptions {
  stdio?: boolean;
  http?: boolean;
  port?: string;
  host?: string;
}

type McpRuntime = typeof import('@plumbus/mcp');
type McpServerConfig = import('@plumbus/mcp').McpServerConfig;

async function loadMcpRuntime(): Promise<McpRuntime> {
  try {
    return await import('@plumbus/mcp');
  } catch {
    console.error('');
    console.error('MCP runtime not installed.');
    console.error('Run: pnpm add @plumbus/mcp');
    console.error('');
    process.exit(1);
  }
}

/**
 * Start the stdio transport on whichever `@plumbus/mcp` is installed. mcp 0.7.2+
 * exports `createMcpServerForCaller` and builds the server from `config` for the stdio
 * principal; older 0.7.x only accepts a prebuilt `{ server }`, so build one with
 * `createMcpServer` as core 0.8.7 did.
 */
export async function startMcpStdio(
  runtime: Pick<McpRuntime, 'createMcpServer' | 'createMcpServerForCaller' | 'startStdioServer'>,
  config: McpServerConfig,
): Promise<unknown> {
  if (typeof runtime.createMcpServerForCaller === 'function') {
    // Built from the config so per-caller instructions resolve for the stdio principal.
    return runtime.startStdioServer({ config });
  }
  const identity = config.server;
  const server = runtime.createMcpServer(config, {
    ...(identity?.name !== undefined ? { name: identity.name } : {}),
    ...(identity?.version !== undefined ? { version: identity.version } : {}),
  });
  return runtime.startStdioServer({ server });
}

export function registerMcpCommand(program: Command): void {
  const mcp = program
    .command('mcp')
    .description('Model Context Protocol — expose capabilities to AI agents');

  mcp
    .command('serve')
    .description('Start an MCP server for capabilities with exposeAs: ["mcp"]')
    .option('--stdio', 'Use stdio transport (default when neither --stdio nor --http is set)')
    .option('--http', 'Use Streamable HTTP transport')
    .option('--port <port>', 'HTTP listen port', '3001')
    .option('--host <host>', 'HTTP listen host', '0.0.0.0')
    .action(async (opts: McpServeOptions) => {
      const useHttp = opts.http === true;
      const useStdio = opts.stdio === true || !useHttp;

      const ctx = await buildMcpServeContext();
      const exposed = ctx.capabilities.getAll().filter(isMcpExposed);
      if (exposed.length === 0) {
        warn('No capabilities with exposeAs: ["mcp"] — MCP server will expose zero tools');
      } else {
        info(`Exposing ${exposed.length} MCP tool(s)`);
      }

      const runtime = await loadMcpRuntime();

      const mcpConfig: McpServerConfig = {
        registry: ctx.capabilities,
        db: ctx.db,
        authAdapter: ctx.routeConfig.authAdapter,
        createDependencies: ctx.routeConfig.createDependencies,
        jobQueue: ctx.jobQueue,
        ...(ctx.idempotencyStore ? { idempotencyStore: ctx.idempotencyStore } : {}),
        ...(ctx.mcpServer ? { server: ctx.mcpServer } : {}),
      };

      const shutdown = async (): Promise<void> => {
        await ctx.closeQueues();
        await ctx.closeDb();
      };

      if (useStdio) {
        info('MCP stdio server running (PLUMBUS_MCP_TOKEN / Bearer for auth)');
        await startMcpStdio(runtime, mcpConfig);
        process.on('SIGINT', () => {
          void shutdown().then(() => process.exit(0));
        });
        return;
      }

      if (useHttp) {
        const port = parseInt(opts.port ?? '3001', 10);
        const host = opts.host ?? '0.0.0.0';
        // `config` is accepted by every 0.7.x; older lines ignore fields they don't know.
        const { close } = await runtime.startHttpServer({
          config: mcpConfig,
          port,
          host,
        });
        success(`MCP HTTP server listening on http://${host}:${port}/mcp`);
        info(`Discovery: http://${host}:${port}/mcp/discovery`);
        const stop = async (): Promise<void> => {
          await close();
          await shutdown();
        };
        process.on('SIGINT', () => {
          void stop().then(() => process.exit(0));
        });
      }
    });

  mcp
    .command('generate')
    .description('Generate MCP manifest and skill files (alias for plumbus generate MCP outputs)')
    .action(async () => {
      const outputDir = resolvePath('.plumbus', 'generated');
      const resources = await discoverResources();
      const registry = new CapabilityRegistry();
      for (const cap of resources.capabilities) {
        if (isMcpExposed(cap)) {
          registry.register(cap);
        }
      }
      const manifest = buildMcpManifest(registry);
      writeFile(path.join(outputDir, 'mcp-manifest.json'), JSON.stringify(manifest, null, 2));
      const generated: string[] = ['mcp-manifest.json'];
      for (const cap of resources.capabilities.filter(isMcpExposed)) {
        assertPathSegment(cap.domain);
        assertPathSegment(cap.name);
        const skillDir = path.join(outputDir, 'skills', cap.domain);
        const skillPath = resolveGeneratedPath(
          outputDir,
          path.relative(outputDir, path.join(skillDir, `${toKebabCase(cap.name)}.md`)),
        );
        writeFile(skillPath, renderSkillFile(cap));
        generated.push(path.join('skills', cap.domain, `${toKebabCase(cap.name)}.md`));
      }
      success(`Generated ${generated.length} MCP artifact(s) under .plumbus/generated/`);
    });

  mcp
    .command('list-tools')
    .description('List MCP-exposed tools from the current app contracts')
    .action(async () => {
      const resources = await discoverResources();
      const registry = new CapabilityRegistry();
      for (const cap of resources.capabilities) {
        if (isMcpExposed(cap)) {
          registry.register(cap);
        }
      }
      const manifest = buildMcpManifest(registry);
      if (manifest.tools.length === 0) {
        warn('No MCP-exposed capabilities found');
        return;
      }
      for (const tool of manifest.tools) {
        console.log(`${tool.name}\t${tool.description}`);
      }
    });
}
