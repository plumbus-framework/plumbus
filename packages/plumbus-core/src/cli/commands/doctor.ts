// ── plumbus doctor ──
// Check environment readiness

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Command } from 'commander';
import { z } from 'zod';
import { loadAppConfig, loadConfig } from '../../config/index.js';
import { postgresConnectionOptions } from '../../data/connection.js';
import { collectRequiredExtensions } from '../../data/entity-index.js';
import { CapabilityRegistry } from '../../execution/capability-registry.js';
import { buildMcpManifest, isMcpExposed } from '../../mcp/index.js';
import { needsWorkerPool } from '../../runtime/bootstrap.js';
import type { PlumbusConfig } from '../../types/config.js';
import { type DiscoveredResources, discoverResources } from '../discover.js';
import { checkUiProvidedPackages } from '../ui-provided-packages.js';
import {
  capabilitySkillBasename,
  detectMonorepoLayout,
  info,
  error as logError,
  resolvePath,
  success,
  warn,
} from '../utils.js';
import {
  AGENT_WIRING_VERSION,
  hasAgentFileImport,
  hasPatchableAgentWiringBlock,
  parseAgentWiringVersion,
} from './init.js';

export interface DoctorCheck {
  name: string;
  status: 'ok' | 'warn' | 'fail';
  message: string;
}

export interface DoctorOptions {
  json?: boolean;
}

const GENERATED_ROOT_AGENT_TITLE = /^# (?:AGENTS|CLAUDE)\.md — Plumbus Framework$/m;

function isGeneratedRootAgentMd(content: string): boolean {
  return GENERATED_ROOT_AGENT_TITLE.test(content) || parseAgentWiringVersion(content) !== undefined;
}

/** Check whether generated agent wiring files are missing or stale */
export function checkAgentWiring(): DoctorCheck {
  const files = [
    { path: '.github/copilot-instructions.md', label: 'copilot', alwaysCandidate: true },
    { path: '.cursor/rules/plumbus.mdc', label: 'cursor', alwaysCandidate: true },
    {
      path: '.cursor/rules/plumbus-capabilities.mdc',
      label: 'cursor-capabilities',
      alwaysCandidate: true,
    },
    { path: 'AGENTS.md', label: 'agents-md', alwaysCandidate: false },
    { path: 'CLAUDE.md', label: 'claude', alwaysCandidate: false },
  ] as const;

  const detected: Array<{ path: string; version?: number; label: string; patchable: boolean }> = [];
  const issues: string[] = [];
  let claudeImportsAgents = false;

  for (const file of files) {
    const absolutePath = resolvePath(file.path);
    if (!fs.existsSync(absolutePath)) {
      if (fs.lstatSync(absolutePath, { throwIfNoEntry: false })?.isSymbolicLink()) {
        issues.push(`${file.path} is a dangling symbolic link; repair its target`);
      }
      continue;
    }

    if (!fs.statSync(absolutePath).isFile()) continue;
    const content = fs.readFileSync(absolutePath, 'utf-8');
    const generated = isGeneratedRootAgentMd(content);
    if (file.label === 'claude' && hasAgentFileImport(content, 'AGENTS.md')) {
      claudeImportsAgents = true;
      const agentsPath = resolvePath('AGENTS.md');
      if (!fs.existsSync(agentsPath) || !fs.statSync(agentsPath).isFile()) {
        issues.push('CLAUDE.md imports AGENTS.md, but the target is missing or is not a file');
      } else {
        const canonical = fs.readFileSync(agentsPath, 'utf8');
        if (!canonical.trim()) issues.push('CLAUDE.md imports an empty AGENTS.md');
        if (
          hasAgentFileImport(canonical, 'CLAUDE.md') ||
          hasAgentFileImport(canonical, 'AGENTS.md')
        ) {
          issues.push('AGENTS.md has a root instruction import cycle; keep shared guidance there');
        }
        if (generated && !hasPatchableAgentWiringBlock(canonical)) {
          issues.push(
            'The generated CLAUDE.md import requires a complete Plumbus block in AGENTS.md',
          );
        }
      }
    } else if (
      file.label === 'claude' &&
      (parseAgentWiringVersion(content) ?? 0) >= 21 &&
      /\bformat=claude\b/.test(content)
    ) {
      issues.push('Generated CLAUDE.md is missing its active @AGENTS.md import');
    }
    if (!file.alwaysCandidate && !generated) {
      continue;
    }

    detected.push({
      path: file.path,
      label: file.label,
      version: parseAgentWiringVersion(content),
      patchable: hasPatchableAgentWiringBlock(content),
    });
  }

  if (detected.length === 0 && issues.length === 0) {
    return {
      name: 'agent-wiring',
      status: 'ok',
      message: claudeImportsAgents
        ? 'CLAUDE.md imports the canonical AGENTS.md; no generated wiring to update'
        : 'No generated agent wiring detected — run `plumbus init` if you use AI coding agents',
    };
  }

  const cursorMain = detected.some((file) => file.label === 'cursor');
  const cursorCapabilities = detected.some((file) => file.label === 'cursor-capabilities');
  let recommendedCommand = 'plumbus init --patch';

  if (cursorMain !== cursorCapabilities) {
    issues.push(
      'Cursor wiring is incomplete (.cursor/rules/plumbus.mdc and plumbus-capabilities.mdc should be generated together)',
    );
  }

  for (const file of detected) {
    if (file.version === undefined) {
      issues.push(
        `${file.path} is unversioned and may predate the current Plumbus wiring template`,
      );
      recommendedCommand = 'plumbus init --force';
      continue;
    }
    if (file.version < AGENT_WIRING_VERSION) {
      if (file.patchable) {
        issues.push(
          `${file.path} uses wiring version ${file.version} (current: ${AGENT_WIRING_VERSION})`,
        );
      } else {
        issues.push(
          `${file.path} uses wiring version ${file.version} but does not contain a patchable Plumbus-managed block`,
        );
        recommendedCommand = 'plumbus init --force';
      }
    }
  }

  if (issues.length > 0) {
    return {
      name: 'agent-wiring',
      status: 'warn',
      message: `${issues.join('; ')}. Review local customizations, then run \`${recommendedCommand}\` to refresh the generated wiring.`,
    };
  }

  return {
    name: 'agent-wiring',
    status: 'ok',
    message: `Generated agent wiring is current (template version ${AGENT_WIRING_VERSION})`,
  };
}

/** Check Node.js version */
export function checkNodeVersion(version = process.versions.node ?? ''): DoctorCheck {
  const parsed = z
    .string()
    .regex(/^\d+\.\d+\.\d+$/)
    .transform((value) => value.split('.').map(Number))
    .safeParse(version);
  const [major = 0, minor = 0] = parsed.success ? parsed.data : [];
  if (parsed.success && ((major === 22 && minor >= 12) || major === 24 || major >= 26)) {
    return { name: 'node', status: 'ok', message: `Node.js v${version}` };
  }
  return {
    name: 'node',
    status: 'fail',
    message: `Node.js v${version} (22.12+ on Node 22, Node 24, or Node 26+ required for Vitest 5)`,
  };
}

/** Check TypeScript availability */
export function checkTypeScript(): DoctorCheck {
  try {
    const pkgPath = resolvePath('node_modules', 'typescript', 'package.json');
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8')) as { version?: string };
      return { name: 'typescript', status: 'ok', message: `TypeScript v${pkg.version}` };
    }
    return { name: 'typescript', status: 'fail', message: 'TypeScript not installed' };
  } catch {
    return { name: 'typescript', status: 'fail', message: 'TypeScript not installed' };
  }
}

/** Check @plumbus/core availability */
export function checkPlumbusCore(): DoctorCheck {
  try {
    const pkgPath = resolvePath('node_modules', '@plumbus/core', 'package.json');
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8')) as { version?: string };
      return { name: '@plumbus/core', status: 'ok', message: `@plumbus/core v${pkg.version}` };
    }
    return {
      name: '@plumbus/core',
      status: 'warn',
      message: '@plumbus/core not found in node_modules (may be workspace root)',
    };
  } catch {
    return { name: '@plumbus/core', status: 'warn', message: '@plumbus/core not accessible' };
  }
}

function isMcpInstalled(): boolean {
  try {
    const pkgPath = resolvePath('node_modules', '@plumbus/mcp', 'package.json');
    return fs.existsSync(pkgPath);
  } catch {
    return false;
  }
}

/** Warn if @plumbus/mcp is installed but mcp.agents is empty. */
export function checkMcpAgentsConfigured(
  config = loadConfig({ environment: 'development' }),
): DoctorCheck | null {
  if (!isMcpInstalled()) return null;
  try {
    const agents = config.mcp?.agents ?? {};
    if (Object.keys(agents).length === 0) {
      return {
        name: 'mcp.agents',
        status: 'warn',
        message:
          '@plumbus/mcp is installed but mcp.agents is empty — MCP calls fall back to JWT then anonymous. Only access.public capabilities will be callable. See docs/mcp/agent-authentication.md.',
      };
    }
    return {
      name: 'mcp.agents',
      status: 'ok',
      message: `mcp.agents configured (${Object.keys(agents).length} agent(s))`,
    };
  } catch {
    return {
      name: 'mcp.agents',
      status: 'warn',
      message: 'Could not load plumbus.config — cannot verify mcp.agents',
    };
  }
}

/** FAIL if any capability is both exposeAs:['mcp'] and access.public:true. */
export async function checkMcpPublicCapabilityFootgun(
  sharedResources?: DiscoveredResources | Promise<DiscoveredResources>,
): Promise<DoctorCheck | null> {
  if (!isMcpInstalled()) return null;
  try {
    const resources = await (sharedResources ?? discoverResources());
    const offenders = resources.capabilities
      .filter((c) => c.exposeAs?.includes('mcp') === true && c.access?.public === true)
      .map((c) => `${c.domain}.${c.name}`);
    if (offenders.length > 0) {
      return {
        name: 'mcp.no-public-tools',
        status: 'fail',
        message: `MCP-exposed capabilities with access.public:true (security risk): ${offenders.join(', ')}`,
      };
    }
    return {
      name: 'mcp.no-public-tools',
      status: 'ok',
      message: 'No MCP-exposed capabilities are public',
    };
  } catch {
    return {
      name: 'mcp.no-public-tools',
      status: 'warn',
      message: 'Could not discover capabilities for public+MCP check',
    };
  }
}

/** Warn if generated skill files drift from current MCP-exposed capabilities. */
export async function checkMcpSkillFilesFresh(
  sharedResources?: DiscoveredResources | Promise<DiscoveredResources>,
): Promise<DoctorCheck | null> {
  if (!isMcpInstalled()) return null;
  try {
    const resources = await (sharedResources ?? discoverResources());
    const registry = new CapabilityRegistry();
    for (const cap of resources.capabilities) if (isMcpExposed(cap)) registry.register(cap);
    const manifest = buildMcpManifest(registry);
    const expected = new Set(
      manifest.tools.map((tool) => {
        const cap = registry.get(tool.name);
        return path.join(
          '.plumbus',
          'generated',
          'skills',
          cap?.domain ?? 'unknown',
          `${capabilitySkillBasename(cap ?? tool.name)}.md`,
        );
      }),
    );
    const skillsRoot = resolvePath('.plumbus', 'generated', 'skills');
    if (!fs.existsSync(skillsRoot)) {
      return manifest.tools.length === 0
        ? {
            name: 'mcp.skill-files',
            status: 'ok',
            message: 'No MCP-exposed capabilities; no skill files needed',
          }
        : {
            name: 'mcp.skill-files',
            status: 'warn',
            message: `${manifest.tools.length} MCP-exposed capabilities but no generated skill files. Run: plumbus generate`,
          };
    }
    const onDisk = new Set<string>();
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = `${dir}/${entry.name}`;
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile() && entry.name.endsWith('.md')) {
          onDisk.add(full.replace(`${process.cwd()}/`, ''));
        }
      }
    };
    walk(skillsRoot);
    const missing = [...expected].filter((f) => !onDisk.has(f));
    const orphaned = [...onDisk].filter((f) => !expected.has(f));
    if (missing.length > 0 || orphaned.length > 0) {
      return {
        name: 'mcp.skill-files',
        status: 'warn',
        message: `Skill files drifted (missing: ${missing.length}, orphaned: ${orphaned.length}). Run: plumbus generate`,
      };
    }
    return {
      name: 'mcp.skill-files',
      status: 'ok',
      message: 'Skill files match current MCP-exposed capabilities',
    };
  } catch {
    return {
      name: 'mcp.skill-files',
      status: 'warn',
      message: 'Could not verify skill-file freshness',
    };
  }
}

/** Check config file exists */
export function checkConfig(): DoctorCheck {
  const configPath = resolvePath('config', 'app.config.ts');
  if (fs.existsSync(configPath)) {
    return { name: 'config', status: 'ok', message: 'config/app.config.ts found' };
  }
  return { name: 'config', status: 'warn', message: 'config/app.config.ts not found' };
}

/** Check app directory structure */
export function checkAppStructure(): DoctorCheck {
  const dirs = ['app/capabilities', 'app/entities', 'app/flows', 'app/events', 'app/prompts'];
  const existing = dirs.filter((d) => fs.existsSync(resolvePath(d)));
  if (existing.length === dirs.length) {
    return { name: 'app-structure', status: 'ok', message: 'All app/ directories present' };
  }
  if (existing.length > 0) {
    return {
      name: 'app-structure',
      status: 'warn',
      message: `Missing: ${dirs.filter((d) => !existing.includes(d)).join(', ')}`,
    };
  }
  return {
    name: 'app-structure',
    status: 'fail',
    message: 'app/ directory not found — run `plumbus create`',
  };
}

/** Check package.json exists */
export function checkPackageJson(): DoctorCheck {
  const pkgPath = resolvePath('package.json');
  if (fs.existsSync(pkgPath)) {
    return { name: 'package.json', status: 'ok', message: 'package.json found' };
  }
  return { name: 'package.json', status: 'fail', message: 'package.json not found' };
}

/** Check @plumbus/ui availability and version */
export function checkPlumbusUi(): DoctorCheck {
  try {
    const pkgPath = resolvePath('node_modules', '@plumbus/ui', 'package.json');
    if (!fs.existsSync(pkgPath)) {
      return {
        name: '@plumbus/ui',
        status: 'warn',
        message: '@plumbus/ui not found (skip if backend-only)',
      };
    }
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8')) as {
      version?: string;
      dependencies?: Record<string, string>;
    };
    const version = pkg.version ?? 'unknown';

    // Check that the bundled next/react versions are current
    const nextRange = pkg.dependencies?.next ?? '';
    const reactRange = pkg.dependencies?.react ?? '';
    const warnings: string[] = [];

    if (nextRange && !nextRange.includes('16')) {
      warnings.push(`next ${nextRange} (v16+ expected)`);
    }
    if (reactRange && !reactRange.includes('19')) {
      warnings.push(`react ${reactRange} (v19+ expected)`);
    }

    if (warnings.length > 0) {
      return {
        name: '@plumbus/ui',
        status: 'warn',
        message: `@plumbus/ui v${version} — outdated deps: ${warnings.join(', ')}. Run \`plumbus upgrade\` or update @plumbus/ui`,
      };
    }

    return { name: '@plumbus/ui', status: 'ok', message: `@plumbus/ui v${version}` };
  } catch {
    return { name: '@plumbus/ui', status: 'warn', message: '@plumbus/ui not accessible' };
  }
}

/** The app takes Next.js, React, Tailwind and TypeScript from @plumbus/ui (`plumbus ui deps`). */
export function checkUiDependencies(root: string = process.cwd()): DoctorCheck {
  const report = checkUiProvidedPackages(root);
  if (report.status === 'skip') {
    return { name: 'ui-dependencies', status: 'ok', message: 'no @plumbus/ui installed' };
  }
  if (report.status === 'ok') {
    return {
      name: 'ui-dependencies',
      status: 'ok',
      message: 'packages supplied by @plumbus/ui come from it',
    };
  }
  // Advisory for now: reported, never fails doctor. `plumbus ui deps` exits 1 when run on purpose.
  return { name: 'ui-dependencies', status: 'warn', message: report.issues.join('; ') };
}

/** Resolve the frontend directory for legacy artifact detection */
function resolveFrontendDir(): string | undefined {
  const layout = detectMonorepoLayout();
  if (layout.isMonorepo && layout.frontendDir && fs.existsSync(layout.frontendDir)) {
    return layout.frontendDir;
  }
  // Single-project: check for Next.js markers in CWD
  const cwd = process.cwd();
  if (
    fs.existsSync(path.join(cwd, 'next.config.ts')) ||
    fs.existsSync(path.join(cwd, 'next.config.js')) ||
    fs.existsSync(path.join(cwd, 'next.config.mjs'))
  ) {
    return cwd;
  }
  return undefined;
}

/** Check for stale legacy UI artifacts (generated/, middleware.ts, API proxy route) */
export function checkLegacyArtifacts(): DoctorCheck {
  const frontendDir = resolveFrontendDir();
  if (!frontendDir) {
    return {
      name: 'legacy-artifacts',
      status: 'ok',
      message: 'No frontend directory detected — skipped',
    };
  }

  const stale: string[] = [];
  if (fs.existsSync(path.join(frontendDir, 'generated'))) {
    stale.push('generated/');
  }
  if (fs.existsSync(path.join(frontendDir, 'middleware.ts'))) {
    stale.push('middleware.ts');
  }
  if (fs.existsSync(path.join(frontendDir, 'app', 'api', 'plumbus', '[...path]', 'route.ts'))) {
    stale.push('app/api/plumbus/[...path]/route.ts');
  }

  if (stale.length > 0) {
    return {
      name: 'legacy-artifacts',
      status: 'warn',
      message: `Stale artifacts found: ${stale.join(', ')}. Run \`plumbus upgrade\` to migrate`,
    };
  }

  return { name: 'legacy-artifacts', status: 'ok', message: 'No legacy artifacts detected' };
}

/** Check PostgreSQL connectivity */
export async function checkPostgreSQL(resolvedConfig?: PlumbusConfig): Promise<DoctorCheck> {
  try {
    const configPath = resolvePath('config', 'app.config.ts');
    if (!fs.existsSync(configPath)) {
      return {
        name: 'postgresql',
        status: 'warn',
        message: 'Config not found — cannot test PostgreSQL',
      };
    }
    // Attempt a TCP connection to the configured host:port
    const config = resolvedConfig ?? (await loadAppConfig());
    const net = await import('node:net');
    return await new Promise<DoctorCheck>((resolve) => {
      const socket = new net.Socket();
      const timeout = setTimeout(() => {
        socket.destroy();
        resolve({
          name: 'postgresql',
          status: 'fail',
          message: `PostgreSQL not reachable at ${config.database.host}:${config.database.port}`,
        });
      }, 3000);
      socket.connect(config.database.port, config.database.host, () => {
        clearTimeout(timeout);
        socket.destroy();
        resolve({
          name: 'postgresql',
          status: 'ok',
          message: `PostgreSQL reachable at ${config.database.host}:${config.database.port}`,
        });
      });
      socket.on('error', () => {
        clearTimeout(timeout);
        socket.destroy();
        resolve({
          name: 'postgresql',
          status: 'fail',
          message: `PostgreSQL not reachable at ${config.database.host}:${config.database.port}`,
        });
      });
    });
  } catch {
    return {
      name: 'postgresql',
      status: 'warn',
      message: 'Could not check PostgreSQL connectivity',
    };
  }
}

/** Warn when split API deploy has background work but no colocated worker. */
export async function checkSplitDeployWorker(
  sharedResources?: DiscoveredResources | Promise<DiscoveredResources>,
): Promise<DoctorCheck> {
  try {
    const role = process.env.PLUMBUS_RUNTIME_ROLE?.toLowerCase();
    if (role !== 'api') {
      return { name: 'split-deploy', status: 'ok', message: 'Runtime role is not api-only' };
    }
    const resources = await (sharedResources ?? discoverResources());
    if (!needsWorkerPool(resources)) {
      return {
        name: 'split-deploy',
        status: 'ok',
        message: 'API-only role with no background work detected',
      };
    }
    return {
      name: 'split-deploy',
      status: 'warn',
      message:
        'PLUMBUS_RUNTIME_ROLE=api with jobs, event handlers, or scheduled flows — run `plumbus worker` separately',
    };
  } catch {
    return { name: 'split-deploy', status: 'warn', message: 'Could not evaluate split deploy' };
  }
}

/** Warn when eventHandler capabilities lack trigger.event. */
export async function checkEventHandlerTriggers(
  sharedResources?: DiscoveredResources | Promise<DiscoveredResources>,
): Promise<DoctorCheck> {
  try {
    const resources = await (sharedResources ?? discoverResources());
    const missing = resources.capabilities.filter(
      (cap) => cap.kind === 'eventHandler' && !cap.trigger?.event,
    );
    if (missing.length === 0) {
      return {
        name: 'event-handler-triggers',
        status: 'ok',
        message: 'All eventHandler capabilities declare trigger.event',
      };
    }
    return {
      name: 'event-handler-triggers',
      status: 'warn',
      message: `${missing.length} eventHandler(s) missing trigger.event: ${missing.map((c) => c.name).join(', ')}`,
    };
  } catch {
    return {
      name: 'event-handler-triggers',
      status: 'warn',
      message: 'Could not scan eventHandler triggers',
    };
  }
}

/** Warn when production uses in-memory queue (single-instance only). */
export function checkProductionQueueBackend(config = loadConfig()): DoctorCheck {
  try {
    if (config.environment !== 'production' && config.environment !== 'staging') {
      return {
        name: 'queue-backend',
        status: 'ok',
        message: 'In-memory queue is acceptable in non-production environments',
      };
    }
    const env = process.env;
    const hasRedis =
      Boolean(env.QUEUE_URL ?? env.REDIS_URL) ||
      env.QUEUE_BACKEND === 'redis' ||
      (config.queue.host !== 'localhost' && config.queue.host !== '127.0.0.1') ||
      config.queue.password !== undefined;
    if (hasRedis) {
      return {
        name: 'queue-backend',
        status: 'ok',
        message: 'Redis queue configuration detected for production',
      };
    }
    return {
      name: 'queue-backend',
      status: 'warn',
      message:
        'Production is using in-memory queues (single-instance only). Configure Redis (QUEUE_URL or REDIS_URL) for multi-replica deployments.',
    };
  } catch {
    return { name: 'queue-backend', status: 'warn', message: 'Could not evaluate queue backend' };
  }
}

/** Check Redis connectivity */
export async function checkRedis(resolvedConfig?: PlumbusConfig): Promise<DoctorCheck> {
  try {
    const configPath = resolvePath('config', 'app.config.ts');
    if (!fs.existsSync(configPath)) {
      return { name: 'redis', status: 'warn', message: 'Config not found — cannot test Redis' };
    }
    const config = resolvedConfig ?? (await loadAppConfig());
    const net = await import('node:net');
    return await new Promise<DoctorCheck>((resolve) => {
      const socket = new net.Socket();
      const timeout = setTimeout(() => {
        socket.destroy();
        resolve({
          name: 'redis',
          status: 'fail',
          message: `Redis not reachable at ${config.queue.host}:${config.queue.port}`,
        });
      }, 3000);
      socket.connect(config.queue.port, config.queue.host, () => {
        clearTimeout(timeout);
        socket.destroy();
        resolve({
          name: 'redis',
          status: 'ok',
          message: `Redis reachable at ${config.queue.host}:${config.queue.port}`,
        });
      });
      socket.on('error', () => {
        clearTimeout(timeout);
        socket.destroy();
        resolve({
          name: 'redis',
          status: 'fail',
          message: `Redis not reachable at ${config.queue.host}:${config.queue.port}`,
        });
      });
    });
  } catch {
    return { name: 'redis', status: 'warn', message: 'Could not check Redis connectivity' };
  }
}

/** Run all doctor checks (sync checks only) */
export function runDoctorChecks(resolvedConfig = loadConfig()): DoctorCheck[] {
  const mcpAgentsCheck = checkMcpAgentsConfigured(resolvedConfig);
  return [
    checkNodeVersion(),
    checkTypeScript(),
    checkPlumbusCore(),
    checkPlumbusUi(),
    checkUiDependencies(),
    checkPackageJson(),
    checkConfig(),
    checkAppStructure(),
    checkAgentWiring(),
    checkLegacyArtifacts(),
    checkProductionQueueBackend(resolvedConfig),
    ...(mcpAgentsCheck ? [mcpAgentsCheck] : []),
  ];
}

/** Check that PostgreSQL extensions required by entity indexes (e.g. pg_trgm) are installed. */
export async function checkRequiredPostgresExtensions(options?: {
  config?: PlumbusConfig;
  resources?: DiscoveredResources | Promise<DiscoveredResources>;
}): Promise<DoctorCheck | null> {
  try {
    const resources = await (options?.resources ?? discoverResources());
    const required = collectRequiredExtensions(resources.entities);
    if (required.length === 0) {
      return null;
    }

    const configPath = resolvePath('config', 'app.config.ts');
    if (!fs.existsSync(configPath)) {
      return {
        name: 'postgresql-extensions',
        status: 'warn',
        message: `Entities require PostgreSQL extension(s) [${required.join(', ')}] — config not found to verify installation`,
      };
    }

    const config = options?.config ?? (await loadAppConfig());
    const postgres = (await import('postgres')).default;
    const pgSql = postgres({
      ...postgresConnectionOptions(config.database),
      connect_timeout: 3,
      max: 1,
    });
    try {
      const rows = (await pgSql`
        SELECT extname FROM pg_extension WHERE extname = ANY(${required})
      `) as Array<{ extname: string }>;
      const installed = new Set(rows.map((r) => r.extname));
      const missing = required.filter((ext) => !installed.has(ext));
      if (missing.length === 0) {
        return {
          name: 'postgresql-extensions',
          status: 'ok',
          message: `Required PostgreSQL extension(s) installed: ${required.join(', ')}`,
        };
      }
      return {
        name: 'postgresql-extensions',
        status: 'warn',
        message:
          `Missing required PostgreSQL extension(s): ${missing.join(', ')}. ` +
          `Run \`plumbus migrate apply\` or install with a privileged role: ` +
          missing.map((ext) => `CREATE EXTENSION IF NOT EXISTS "${ext}";`).join(' '),
      };
    } finally {
      await pgSql.end();
    }
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      name: 'postgresql-extensions',
      status: 'warn',
      message: `Could not verify required PostgreSQL extensions: ${detail}`,
    };
  }
}

/** Run all doctor checks including async connectivity tests */
export async function runFullDoctorChecks(): Promise<DoctorCheck[]> {
  const appConfig = await loadAppConfig();
  const syncChecks = runDoctorChecks(appConfig);
  const sharedResources = discoverResources();
  // Prevent unhandled rejection warnings before individual checks catch discovery errors.
  sharedResources.catch(() => {});
  const [
    pgCheck,
    extensionsCheck,
    redisCheck,
    mcpPublicCheck,
    mcpSkillsCheck,
    splitDeploy,
    eventHandlers,
  ] = await Promise.all([
    checkPostgreSQL(appConfig),
    checkRequiredPostgresExtensions({ config: appConfig, resources: sharedResources }),
    checkRedis(appConfig),
    checkMcpPublicCapabilityFootgun(sharedResources),
    checkMcpSkillFilesFresh(sharedResources),
    checkSplitDeployWorker(sharedResources),
    checkEventHandlerTriggers(sharedResources),
  ]);
  const optional = [extensionsCheck, mcpPublicCheck, mcpSkillsCheck].filter(
    (c): c is DoctorCheck => c !== null,
  );
  return [...syncChecks, pgCheck, redisCheck, splitDeploy, eventHandlers, ...optional];
}

export function registerDoctorCommand(program: Command): void {
  program
    .command('doctor')
    .description('Check environment readiness')
    .option('--json', 'Output as JSON')
    .action(async (opts: DoctorOptions) => {
      const checks = await runFullDoctorChecks();

      if (opts.json) {
        console.log(JSON.stringify({ checks }, null, 2));
        return;
      }

      console.log('\nPlumbus Doctor\n');
      for (const check of checks) {
        switch (check.status) {
          case 'ok':
            success(`${check.name}: ${check.message}`);
            break;
          case 'warn':
            warn(`${check.name}: ${check.message}`);
            break;
          case 'fail':
            logError(`${check.name}: ${check.message}`);
            break;
        }
      }

      const fails = checks.filter((c) => c.status === 'fail');
      const warns = checks.filter((c) => c.status === 'warn');
      console.log(
        `\n${checks.length - fails.length - warns.length} passed, ${warns.length} warnings, ${fails.length} failures`,
      );

      if (fails.length > 0) {
        info('Fix the failures above before starting development.');
        process.exit(1);
      }
    });
}
