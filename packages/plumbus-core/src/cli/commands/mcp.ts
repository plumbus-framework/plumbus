import { assertPathSegment, resolveGeneratedPath } from '../scaffold-validation.js';
// ── plumbus mcp ──
// Expose MCP-exposed capabilities over stdio or HTTP.

import type { Command } from 'commander';
import { CapabilityRegistry } from '../../execution/capability-registry.js';
import { buildMcpManifest, isMcpExposed, renderSkillFile } from '../../mcp/index.js';
import { buildMcpServeContext } from '../mcp-serve-context.js';
import { discoverResources } from '../discover.js';
import * as path from 'node:path';
import { z } from 'zod';
import { info, resolvePath, success, toKebabCase, warn, writeFile } from '../utils.js';

export interface McpServeOptions {
  stdio?: boolean;
  http?: boolean;
  port?: string;
  host?: string;
  allowedHost?: string[];
  allowedOrigin?: string[];
  maxSessionsPerPrincipal?: string;
  filterAnonymousDiscovery?: boolean;
  structuredOutput?: boolean;
}

/** On, unless `--no-structured-output` or `PLUMBUS_MCP_STRUCTURED_OUTPUT=false`. */
export function resolveMcpStructuredOutput(
  opts: { structuredOutput?: boolean },
  env: Record<string, string | undefined> = process.env,
): boolean {
  return (
    opts.structuredOutput !== false &&
    env.PLUMBUS_MCP_STRUCTURED_OUTPUT?.trim().toLowerCase() !== 'false'
  );
}

/**
 * Resolve the MCP HTTP listen port from `--port` or `PLUMBUS_MCP_PORT`.
 * No default port is assumed.
 */
export function resolveMcpPort(
  explicit: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const fromFlag = explicit?.trim();
  const raw = fromFlag || env.PLUMBUS_MCP_PORT?.trim();
  if (!raw) {
    throw new Error(
      '--port is required with --http (or set PLUMBUS_MCP_PORT). No default listen port is assumed.',
    );
  }
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(
      `Invalid port "${raw}". Expected an integer in 1-65535 from --port or PLUMBUS_MCP_PORT.`,
    );
  }
  return port;
}

/** HTTP hardening options `plumbus mcp serve --http` forwards to `startHttpServer`. */
export interface McpHttpHardeningOptions {
  allowedHosts?: string[];
  allowedOrigins?: string[];
  maxSessionsPerPrincipal?: number;
  /** Anonymous discovery lists only the tools an anonymous caller may invoke. */
  filterAnonymousDiscovery?: boolean;
}

const McpHttpHardeningSchema = z.object({
  allowedHosts: z.array(z.string().trim().min(1).max(255)).max(256).optional(),
  allowedOrigins: z.array(z.string().trim().min(1).max(2048)).max(256).optional(),
  maxSessionsPerPrincipal: z.coerce.number().int().positive().max(100_000).optional(),
});

type Resolved<T> = { ok: true; value: T } | { ok: false; message: string };

/**
 * One list option: the repeatable/comma-separated flag wins over the env var. A flag or env
 * var that is present but holds no entry (`PLUMBUS_MCP_ALLOWED_HOSTS=""`, `--allowed-host ,`)
 * is an error, never "unset": an operator who meant to restrict hosts must not silently get
 * the default.
 */
function resolveList(
  flagValues: string[] | undefined,
  flagName: string,
  envName: string,
  env: NodeJS.ProcessEnv,
): Resolved<string[] | undefined> {
  const source = flagValues !== undefined ? `--${flagName}` : envName;
  const raw = flagValues ?? (env[envName] === undefined ? undefined : [env[envName] ?? '']);
  if (raw === undefined) return { ok: true, value: undefined };
  const items = raw
    .flatMap((v) => v.split(','))
    .map((v) => v.trim())
    .filter((v) => v.length > 0);
  if (items.length === 0) {
    return { ok: false, message: `Invalid MCP HTTP option ${source}: set but empty` };
  }
  return { ok: true, value: items };
}

/**
 * Resolve DNS-rebinding allowlists and the per-principal session quota from CLI flags,
 * falling back to `PLUMBUS_MCP_ALLOWED_HOSTS` / `PLUMBUS_MCP_ALLOWED_ORIGINS` /
 * `PLUMBUS_MCP_MAX_SESSIONS_PER_PRINCIPAL` (comma-separated lists). Invalid or empty values
 * fail closed: the server does not start. Only called for `--http`.
 */
export function resolveMcpHttpHardening(
  opts: Pick<
    McpServeOptions,
    'allowedHost' | 'allowedOrigin' | 'maxSessionsPerPrincipal' | 'filterAnonymousDiscovery'
  >,
  env: NodeJS.ProcessEnv = process.env,
): Resolved<McpHttpHardeningOptions> {
  const hosts = resolveList(opts.allowedHost, 'allowed-host', 'PLUMBUS_MCP_ALLOWED_HOSTS', env);
  if (!hosts.ok) return hosts;
  const origins = resolveList(
    opts.allowedOrigin,
    'allowed-origin',
    'PLUMBUS_MCP_ALLOWED_ORIGINS',
    env,
  );
  if (!origins.ok) return origins;
  const rawMax = opts.maxSessionsPerPrincipal ?? env.PLUMBUS_MCP_MAX_SESSIONS_PER_PRINCIPAL;
  if (rawMax !== undefined && rawMax.trim() === '') {
    return {
      ok: false,
      message: 'Invalid MCP HTTP option maxSessionsPerPrincipal: set but empty',
    };
  }
  // `--filter-anonymous-discovery`, else `PLUMBUS_MCP_FILTER_ANONYMOUS_DISCOVERY` (`true` |
  // `false`); any other value set in the variable fails closed like the other options.
  let filterAnonymousDiscovery: boolean | undefined;
  if (opts.filterAnonymousDiscovery === true) {
    filterAnonymousDiscovery = true;
  } else {
    const rawFilter = env.PLUMBUS_MCP_FILTER_ANONYMOUS_DISCOVERY;
    if (rawFilter !== undefined) {
      const normalized = rawFilter.trim();
      if (normalized !== 'true' && normalized !== 'false') {
        return {
          ok: false,
          message:
            'Invalid MCP HTTP option filterAnonymousDiscovery: PLUMBUS_MCP_FILTER_ANONYMOUS_DISCOVERY must be "true" or "false"',
        };
      }
      if (normalized === 'true') filterAnonymousDiscovery = true;
    }
  }
  const parsed = McpHttpHardeningSchema.safeParse({
    allowedHosts: hosts.value,
    allowedOrigins: origins.value,
    maxSessionsPerPrincipal: rawMax,
  });
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return {
      ok: false,
      message: `Invalid MCP HTTP option ${issue?.path.join('.') ?? ''}: ${issue?.message ?? 'invalid'}`,
    };
  }
  const value: McpHttpHardeningOptions = {};
  if (parsed.data.allowedHosts) value.allowedHosts = parsed.data.allowedHosts;
  if (parsed.data.allowedOrigins) value.allowedOrigins = parsed.data.allowedOrigins;
  if (parsed.data.maxSessionsPerPrincipal !== undefined) {
    value.maxSessionsPerPrincipal = parsed.data.maxSessionsPerPrincipal;
  }
  if (filterAnonymousDiscovery) value.filterAnonymousDiscovery = true;
  return { ok: true, value };
}

/** Lowest `MCP_REQUEST_GUARD_VERSION` that enforces the options the CLI forwards. */
export const MIN_MCP_REQUEST_GUARD_VERSION = 2;

/** Lowest `MCP_REQUEST_GUARD_VERSION` that honours `filterAnonymousDiscovery`. */
export const MIN_MCP_FILTER_DISCOVERY_GUARD_VERSION = 3;

/**
 * Whether the installed `@plumbus/mcp` enforces the Host/Origin guard and session quota.
 * Detected by feature (the exported `MCP_REQUEST_GUARD_VERSION` marker), not by version
 * string: older runtimes ignore unknown `startHttpServer` options, which would silently
 * drop the hardening an operator asked for.
 */
export function checkMcpHttpHardeningSupport(
  runtime: { MCP_REQUEST_GUARD_VERSION?: unknown },
  hardening: McpHttpHardeningOptions,
): Resolved<{ guarded: boolean }> {
  const version = runtime.MCP_REQUEST_GUARD_VERSION;
  const guarded = typeof version === 'number' && version >= MIN_MCP_REQUEST_GUARD_VERSION;
  if (
    hardening.filterAnonymousDiscovery === true &&
    !(typeof version === 'number' && version >= MIN_MCP_FILTER_DISCOVERY_GUARD_VERSION)
  ) {
    return {
      ok: false,
      message:
        'The installed @plumbus/mcp does not support --filter-anonymous-discovery (or ' +
        'PLUMBUS_MCP_FILTER_ANONYMOUS_DISCOVERY) and would list every tool to anonymous callers. ' +
        'Upgrade it: pnpm add @plumbus/mcp@latest',
    };
  }
  if (guarded || Object.keys(hardening).length === 0) return { ok: true, value: { guarded } };
  return {
    ok: false,
    message:
      'The installed @plumbus/mcp does not support --allowed-host / --allowed-origin / ' +
      '--max-sessions-per-principal (or their PLUMBUS_MCP_* variables) and would ignore them. ' +
      'Upgrade it: pnpm add @plumbus/mcp@latest',
  };
}

function collect(value: string, previous: string[] | undefined): string[] {
  return [...(previous ?? []), value];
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
    .option('--port <port>', 'HTTP listen port (or set PLUMBUS_MCP_PORT)')
    .option('--host <host>', 'HTTP listen host', '0.0.0.0')
    .option(
      '--allowed-host <host>',
      'Host header the HTTP server answers, enforced for every client (repeatable or comma-separated; *.domain wildcards)',
      collect,
    )
    .option(
      '--allowed-origin <origin>',
      'Browser Origin allowed besides same-origin; when set, other Origins are refused (repeatable or comma-separated)',
      collect,
    )
    .option(
      '--max-sessions-per-principal <n>',
      'Fair share of stateful HTTP sessions per principal, applied only at capacity (default 32)',
    )
    .option(
      '--filter-anonymous-discovery',
      'Anonymous discovery lists only the tools an anonymous caller may invoke (or set PLUMBUS_MCP_FILTER_ANONYMOUS_DISCOVERY=true)',
    )
    .option(
      '--no-structured-output',
      "Do not publish tools' outputSchema or return structuredContent (or PLUMBUS_MCP_STRUCTURED_OUTPUT=false)",
    )
    .action(async (opts: McpServeOptions) => {
      const useHttp = opts.http === true;
      const useStdio = opts.stdio === true || !useHttp;
      let httpPort: number | undefined;
      if (useHttp) {
        try {
          httpPort = resolveMcpPort(opts.port);
        } catch (err) {
          console.error(err instanceof Error ? err.message : String(err));
          process.exit(1);
        }
      }

      // HTTP-only settings: never validated (or able to break startup) for stdio.
      let hardening: McpHttpHardeningOptions = {};
      if (useHttp && !useStdio) {
        const resolved = resolveMcpHttpHardening(opts);
        if (!resolved.ok) {
          console.error(resolved.message);
          process.exit(1);
        }
        hardening = resolved.value;
      }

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
        structuredOutput: resolveMcpStructuredOutput(opts),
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
        const port = httpPort as number;
        const host = opts.host ?? '0.0.0.0';
        const support = checkMcpHttpHardeningSupport(
          runtime as { MCP_REQUEST_GUARD_VERSION?: unknown },
          hardening,
        );
        if (!support.ok) {
          console.error(support.message);
          await shutdown();
          process.exit(1);
        }
        // `config` is accepted by every 0.7.x.
        const { close } = await runtime.startHttpServer({
          config: mcpConfig,
          port,
          host,
          ...hardening,
        });
        if (!support.value.guarded) {
          warn(
            'The installed @plumbus/mcp has no Host/Origin guard (DNS-rebinding protection). ' +
              'Upgrade it: pnpm add @plumbus/mcp@latest',
          );
        } else if (!hardening.allowedHosts) {
          info(
            'Host check: without --allowed-host, browser pages that address this server by an ' +
              'unknown name over loopback are refused (DNS rebinding); other clients are served ' +
              'on any Host. Set --allowed-host (or PLUMBUS_MCP_ALLOWED_HOSTS) to restrict names.',
          );
        }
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
