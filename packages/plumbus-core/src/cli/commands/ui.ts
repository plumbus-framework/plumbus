// ── plumbus ui ──
// Generate frontend-facing source files and scaffolds via @plumbus/ui.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { type Command, InvalidArgumentError } from 'commander';
import { z } from 'zod';
import { isApiExposed } from '../../api/exposure.js';
import {
  type E2EActionDescriptor,
  type E2EPageDescriptor,
  type E2EQueryDescriptor,
  generateE2ETest,
} from '../../testing/scaffolding.js';
import { computeStatus, formatTranslationStatus } from '../../translations/status.js';
import type { CapabilityContract } from '../../types/capability.js';
import type { FlowDefinition } from '../../types/flow.js';
import type { TranslationDefinition } from '../../types/translation.js';
import { discoverResources } from '../discover.js';
import { type GeneratedFile, writeGeneratedFiles, writeScaffoldFiles } from '../scaffold-write.js';
import { checkUiProvidedPackages } from '../ui-provided-packages.js';
import {
  detectMonorepoLayout,
  info,
  migrateUiLegacyStructure,
  resolvePath,
  success,
  warn,
  writeFile,
} from '../utils.js';

// ── Helpers ──

const QueryCacheTtl = z.string().regex(/^\d+$/).pipe(z.coerce.number<string>().int().min(0));

function parseQueryCacheTtl(value: string): number {
  const result = QueryCacheTtl.safeParse(value);
  if (!result.success) {
    throw new InvalidArgumentError('Expected a non-negative integer in milliseconds.');
  }
  return result.data;
}

export function resolveAuthTransport(value: string | undefined): 'session' | 'bearer' | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === 'session' || value === 'bearer') {
    return value;
  }
  throw new Error(`Invalid --auth-transport "${value}"; expected "session" or "bearer"`);
}

const UI_API_BASE_ENV_KEYS = ['NEXT_PUBLIC_API_BASE_URL', 'API_BASE_URL'] as const;

function normalizeHttpUrl(url: string, source: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Invalid ${source} "${url}". Must be an absolute http(s) URL.`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${source} must use http: or https: (got ${parsed.protocol}).`);
  }
  return url.replace(/\/+$/, '');
}

/** Resolve the UI API base from `--api-base-url` or env. No localhost port default. */
export function resolveUiApiBaseUrl(
  explicit: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const fromFlag = explicit?.trim();
  if (fromFlag) {
    return normalizeHttpUrl(fromFlag, '--api-base-url');
  }
  for (const key of UI_API_BASE_ENV_KEYS) {
    const value = env[key]?.trim();
    if (value) {
      return normalizeHttpUrl(value, key);
    }
  }
  throw new Error(
    '--api-base-url is required (or set NEXT_PUBLIC_API_BASE_URL / API_BASE_URL). No default API port is assumed.',
  );
}

/** Resolve the E2E frontend base from `--base-url` or `E2E_BASE_URL`. No localhost port default. */
export function resolveE2eBaseUrl(
  explicit: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const fromFlag = explicit?.trim();
  if (fromFlag) {
    return normalizeHttpUrl(fromFlag, '--base-url');
  }
  const fromEnv = env.E2E_BASE_URL?.trim();
  if (fromEnv) {
    return normalizeHttpUrl(fromEnv, 'E2E_BASE_URL');
  }
  throw new Error(
    '--base-url is required (or set E2E_BASE_URL). No default frontend port is assumed.',
  );
}

// ── Types for dynamically loaded @plumbus/ui ──

interface FlowTriggerInput {
  name: string;
  domain: string;
  description: string | undefined;
}

interface ClientGeneratorConfig {
  baseUrl?: string;
  includeJsDoc?: boolean;
  authTransport?: 'session' | 'bearer';
  /** @plumbus/ui 0.9.1+; older versions ignore it. */
  dedupeQueries?: boolean;
  queryCacheTtlMs?: number;
}

interface AuthHelperConfig {
  provider?: string;
  transport?: 'session' | 'bearer';
  tokenKey?: string;
  multiTenant?: boolean;
}

interface NextjsTemplateConfig {
  appName: string;
  auth?: boolean;
  authTransport?: 'session' | 'bearer';
  apiBaseUrl?: string;
}

interface GeneratedTranslationFile {
  path: string;
  content: string;
}

interface UiGenerateOptions {
  outDir?: string;
  baseUrl?: string;
  authProvider?: string;
  authTransport?: 'session' | 'bearer';
  tokenKey?: string;
  multiTenant?: boolean;
  includeJsDoc?: boolean;
  splitLocaleBundles?: boolean;
  lazyLocales?: boolean;
  serverLocaleCookie?: boolean;
  serverMessages?: boolean;
  splitClient?: boolean;
  dedupeQueries?: boolean;
  queryCacheTtl?: number;
  skipLocaleParity?: boolean;
  json?: boolean;
}

interface UiNextjsOptions extends UiGenerateOptions {
  appName?: string;
  apiBaseUrl?: string;
  auth?: boolean;
  force?: boolean;
}

export interface UiGeneratorModule {
  /** Marker exported by `@plumbus/ui` versions that support `queryCacheTtlMs` and `lazyLocales`. */
  supportsQueryCacheTtl?: boolean;
  generateClientModule(
    capabilities: CapabilityContract[],
    flows: FlowTriggerInput[],
    config?: ClientGeneratorConfig,
  ): string;
  generateHooksModule(capabilities: CapabilityContract[], config?: ClientGeneratorConfig): string;
  /** @plumbus/ui 0.9.1+ */
  generateSplitClientFiles?(
    capabilities: CapabilityContract[],
    flows: FlowTriggerInput[],
    config?: ClientGeneratorConfig,
  ): GeneratedFile[];
  /** @plumbus/ui 0.9.1+ */
  generateSplitHooksFiles?(
    capabilities: CapabilityContract[],
    config?: ClientGeneratorConfig,
  ): GeneratedFile[];
  generateAuthModule(config?: AuthHelperConfig): string;
  generateFormHintsModule(capabilities: CapabilityContract[]): string;
  generateTranslationModule?(
    definitions: TranslationDefinition[],
    options?: {
      splitLocaleBundles?: boolean;
      lazyLocales?: boolean;
      serverLocaleCookie?: boolean;
      serverMessages?: boolean;
    },
  ): GeneratedTranslationFile[];
  generateNextjsTemplate(
    config: NextjsTemplateConfig,
    capabilities?: CapabilityContract[],
  ): GeneratedFile[];
}

function toFlowTriggers(flows: FlowDefinition[]): FlowTriggerInput[] {
  return flows.map((flow) => ({
    name: flow.name,
    domain: flow.domain,
    description: flow.description,
  }));
}

// ── E2E Page Discovery ──

/**
 * Scan a Next.js frontend for page.tsx files that contain ActionPanel components.
 * Extracts route, panel titles, submit labels, and field names from the source.
 */
function discoverFrontendPages(frontendDir: string): E2EPageDescriptor[] {
  const appDir = path.join(frontendDir, 'app');
  if (!fs.existsSync(appDir)) return [];

  const pages: E2EPageDescriptor[] = [];
  scanPagesRecursive(appDir, '', pages);
  return pages;
}

function scanPagesRecursive(dir: string, routePrefix: string, out: E2EPageDescriptor[]): void {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === 'api') continue; // skip API routes
    if (entry.isDirectory()) {
      scanPagesRecursive(path.join(dir, entry.name), `${routePrefix}/${entry.name}`, out);
    }
    if (entry.name === 'page.tsx' || entry.name === 'page.ts') {
      const filePath = path.join(dir, entry.name);
      const source = fs.readFileSync(filePath, 'utf-8');
      const page = parsePageSource(source, routePrefix || '/');
      if (page) out.push(page);
    }
  }
}

function parsePageSource(source: string, route: string): E2EPageDescriptor | null {
  // Extract ActionPanel usages
  const actionPanelRegex = /<ActionPanel\s[\s\S]*?\/>/gs;
  const panels = [...source.matchAll(actionPanelRegex)];
  if (panels.length === 0) {
    // Page might still be worth testing if it has headings
    const hasH1 = /<h1[^>]*>/.test(source);
    if (!hasH1) return null;
  }

  const actions: E2EActionDescriptor[] = [];
  for (const match of panels) {
    const panelStr = match[0];
    const titleMatch = panelStr.match(/title="([^"]+)"/);
    const submitMatch = panelStr.match(/submitLabel="([^"]+)"/);
    const fieldsMatch = panelStr.match(/fields=\{(\w+)\}/);
    const title = titleMatch?.[1] ?? 'Unknown panel';
    const submitLabel = submitMatch?.[1] ?? 'Submit';

    // Try to extract field names from the fields array variable
    let fields: string[] = [];
    if (fieldsMatch) {
      const varName = fieldsMatch[1];
      // Find the const declaration for this fields array
      const varRegex = new RegExp(`const\\s+${varName}[^=]*=\\s*\\[([\\s\\S]*?)\\];`);
      const varMatch = source.match(varRegex);
      if (varMatch?.[1]) {
        const nameMatches = [...varMatch[1].matchAll(/name:\s*"([^"]+)"/g)];
        fields = nameMatches.map((m) => m[1] ?? '');
      }
    }

    actions.push({ title, submitLabel, fields });
  }

  // Detect query panels (NextTargetPanel, BudgetPanel, etc. — articles with status-card class)
  const queries: E2EQueryDescriptor[] = [];
  const queryHeadings = [...source.matchAll(/<h3>([^<]+)<\/h3>/g)];
  for (const h of queryHeadings) {
    if (h[1] && !actions.some((a) => a.title === h[1])) {
      queries.push({ title: h[1] });
    }
  }

  const pageName =
    route === '/'
      ? 'Home'
      : route
          .replace(/^\//, '')
          .replace(/\//g, ' ')
          .replace(/\b\w/g, (c) => c.toUpperCase());

  return { route, pageName, actions, queries };
}

export function generateE2EVitestConfig(baseUrl: string): string {
  return `export default {
  test: {
    include: ["**/*.e2e.ts"],
    exclude: ["**/node_modules/**", "**/.git/**", "**/vitest.config.*"],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    pool: "forks",
    maxWorkers: 1,
    fileParallelism: false,
  },
};

// E2E_BASE_URL default: ${baseUrl}
`;
}

function nextEnvTypesFile(): GeneratedFile {
  return {
    path: 'next-env.d.ts',
    content: `/// <reference types="next" />
/// <reference types="next/image-types/global" />

// This file is auto-generated by Next.js.
`,
  };
}

/** Fetch, hooks, and form hints are HTTP wrappers — skip capabilities that are not `exposeAs: ['api']`. */
function httpApiCapabilities(capabilities: CapabilityContract[]): CapabilityContract[] {
  return capabilities.filter((cap) => isApiExposed(cap) && cap.kind !== 'eventHandler');
}

export function generateUiModuleFiles(
  capabilities: CapabilityContract[],
  flows: FlowDefinition[],
  generators: UiGeneratorModule,
  options: UiGenerateOptions,
  directoryPrefix = '',
  translations: TranslationDefinition[] = [],
): GeneratedFile[] {
  const prefix = directoryPrefix ? `${directoryPrefix}/` : '';
  const httpCapabilities = httpApiCapabilities(capabilities);
  const authTransport = resolveAuthTransport(options.authTransport);
  const clientConfig = {
    baseUrl: options.baseUrl,
    includeJsDoc: options.includeJsDoc,
    authTransport,
    ...(options.dedupeQueries ? { dedupeQueries: true } : {}),
    ...(options.queryCacheTtl ? { queryCacheTtlMs: options.queryCacheTtl } : {}),
  } satisfies ClientGeneratorConfig;
  const authConfig = {
    provider: options.authProvider ?? 'jwt',
    transport: authTransport,
    tokenKey: options.tokenKey,
    multiTenant: options.multiTenant,
  } satisfies AuthHelperConfig;

  const files: GeneratedFile[] = [];
  if ((options.splitClient || options.dedupeQueries) && !generators.generateSplitClientFiles) {
    throw new Error('--split-client and --dedupe-queries need @plumbus/ui 0.10.0-beta.5 or later');
  }
  if (options.queryCacheTtl && generators.supportsQueryCacheTtl !== true) {
    throw new Error(
      '--query-cache-ttl needs a newer @plumbus/ui version with queryCacheTtlMs support',
    );
  }
  if (options.lazyLocales && generators.supportsQueryCacheTtl !== true) {
    throw new Error('--lazy-locales needs a newer @plumbus/ui version');
  }
  if (options.splitClient) {
    if (!generators.generateSplitClientFiles || !generators.generateSplitHooksFiles) {
      throw new Error('--split-client needs @plumbus/ui 0.10.0-beta.5 or later');
    }
    for (const file of [
      ...generators.generateSplitClientFiles(httpCapabilities, toFlowTriggers(flows), clientConfig),
      ...generators.generateSplitHooksFiles(httpCapabilities, clientConfig),
    ]) {
      files.push({ path: `${prefix}${file.path}`, content: file.content });
    }
  } else {
    files.push(
      {
        path: `${prefix}lib/client.ts`,
        content: generators.generateClientModule(
          httpCapabilities,
          toFlowTriggers(flows),
          clientConfig,
        ),
      },
      {
        path: `${prefix}hooks/hooks.ts`,
        content: generators.generateHooksModule(httpCapabilities, clientConfig),
      },
    );
  }
  files.push(
    {
      path: `${prefix}lib/auth.ts`,
      content: generators.generateAuthModule(authConfig),
    },
    {
      path: `${prefix}lib/form-hints.ts`,
      content: generators.generateFormHintsModule(httpCapabilities),
    },
  );

  // Generate i18n modules if translations are available
  if (translations.length > 0 && generators.generateTranslationModule) {
    const i18nFiles = generators.generateTranslationModule(translations, {
      splitLocaleBundles: options.splitLocaleBundles,
      serverLocaleCookie: options.serverLocaleCookie,
      ...(options.lazyLocales ? { lazyLocales: true } : {}),
      ...(options.serverMessages ? { serverMessages: true } : {}),
    });
    for (const file of i18nFiles) {
      files.push({ path: `${prefix}${file.path}`, content: file.content });
    }
  }

  return files;
}

export function generateNextjsAppFiles(
  appName: string,
  capabilities: CapabilityContract[],
  flows: FlowDefinition[],
  generators: UiGeneratorModule,
  options: UiNextjsOptions,
  translations: TranslationDefinition[] = [],
): GeneratedFile[] {
  const templateFiles = generators.generateNextjsTemplate(
    {
      appName,
      auth: options.auth,
      authTransport: options.authTransport,
      apiBaseUrl: options.apiBaseUrl,
    },
    capabilities,
  );

  const moduleFiles = generateUiModuleFiles(
    capabilities,
    flows,
    generators,
    {
      ...options,
      baseUrl: options.baseUrl,
    },
    '',
    translations,
  );

  return [...templateFiles, nextEnvTypesFile(), ...moduleFiles];
}

async function loadUiGenerators(): Promise<UiGeneratorModule> {
  try {
    const resolvedPath = path.join(
      process.cwd(),
      'node_modules',
      '@plumbus',
      'ui',
      'dist',
      'index.js',
    );

    if (!fs.existsSync(resolvedPath)) {
      throw new Error('missing-ui-dist');
    }

    return (await import(pathToFileURL(resolvedPath).href)) as UiGeneratorModule;
  } catch {
    throw new Error(
      'Could not load @plumbus/ui. Install or link @plumbus/ui in the application before running `plumbus ui` commands.',
    );
  }
}

function printMigrationSummary(migration: import('../utils.js').MigrationResult): void {
  const total =
    migration.movedFiles.length + migration.rewrittenImports.length + migration.deletedPaths.length;
  if (total === 0) return;

  info('Migrating legacy UI structure...');
  for (const moved of migration.movedFiles) {
    warn(`  Moved: ${moved}`);
  }
  for (const deleted of migration.deletedPaths) {
    warn(`  Removed: ${deleted}`);
  }
  if (migration.rewrittenImports.length > 0) {
    warn(`  Rewrote imports in ${migration.rewrittenImports.length} file(s)`);
  }
  success('Legacy migration complete');
}

const UI_GENERATE_TSCONFIG_CANDIDATES = ['frontend', 'web', 'client', 'app'] as const;

function directoryExists(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Resolve where `plumbus ui generate` writes.
 * Uses `--out-dir` or a detected frontend directory (monorepo `frontend/`, an existing
 * `frontend/` folder, or `frontend`/`web`/`client`/`app` with `tsconfig.json`).
 * Does not fall back to `.plumbus/generated/ui`.
 */
export function resolveGenerateOutDir(
  explicit: string | undefined,
  cwd: string = process.cwd(),
): string {
  const fromFlag = explicit?.trim();
  if (fromFlag) {
    return fromFlag;
  }

  const monorepo = detectMonorepoLayout(cwd);
  if (monorepo.isMonorepo && monorepo.frontendDir) {
    return 'frontend';
  }

  if (directoryExists(path.join(cwd, 'frontend'))) {
    return 'frontend';
  }

  for (const candidate of UI_GENERATE_TSCONFIG_CANDIDATES) {
    if (fs.existsSync(path.join(cwd, candidate, 'tsconfig.json'))) {
      return candidate;
    }
  }

  throw new Error(
    '--out-dir is required (or add a frontend/ directory). No last-resort write to .plumbus/generated/ui.',
  );
}

/**
 * Fail closed on incomplete locale coverage unless `--skip-locale-parity`.
 * Uses the same `computeStatus` util as `plumbus translation status`.
 */
export function enforceLocaleParity(
  translations: TranslationDefinition[],
  skipLocaleParity?: boolean,
): void {
  if (translations.length === 0) return;

  if (skipLocaleParity) {
    warn('Skipping locale parity check (--skip-locale-parity)');
    return;
  }

  const status = computeStatus(translations);
  if (status.incomplete === 0) return;

  for (const line of formatTranslationStatus(status)) {
    console.log(line);
  }
  warn(
    `${status.incomplete} locale(s) have incomplete translations — refusing to generate i18n modules`,
  );
  warn('Fix catalogs or re-run with --skip-locale-parity (not recommended for CI)');
  process.exit(1);
}

export function registerUiCommand(program: Command): void {
  const ui = program
    .command('ui')
    .description('Generate frontend source files and scaffolds with @plumbus/ui');

  ui.command('generate')
    .description('Generate UI modules (client, hooks, auth, form hints) from discovered contracts')
    .option(
      '--out-dir <path>',
      'Output directory (auto-detects frontend/; required when none is found)',
    )
    .option('--base-url <url>', 'Base URL prepended to generated API calls', '')
    .option('--auth-provider <provider>', 'Auth provider for generated auth helpers', 'jwt')
    .option(
      '--auth-transport <transport>',
      'Auth credential transport for generated modules: session (default, HttpOnly cookie) or bearer (token in localStorage)',
    )
    .option('--token-key <key>', 'Storage key for generated auth helpers')
    .option('--multi-tenant', 'Include tenant helpers in generated auth module')
    .option('--include-jsdoc', 'Emit JSDoc comments in generated client and hook modules')
    .option(
      '--split-locale-bundles',
      'Emit per-locale message bundles under i18n/locales/ (default: single i18n/messages.ts)',
    )
    .option(
      '--server-locale-cookie',
      'Resolve locale from the plumbus-ui-locale cookie in the request config (dynamic rendering; not compatible with output: export)',
    )
    .option(
      '--lazy-locales',
      'Bundle only the default locale with the client and load others when shown; pass initialMessages with a non-default initialLocale (implies --split-locale-bundles)',
    )
    .option(
      '--server-messages',
      'Keep message catalogs out of the browser bundle: the root layout passes initialMessages, other locales load on switch (implies --split-locale-bundles)',
    )
    .option(
      '--split-client',
      'Emit one module per endpoint and hook behind lib/client.ts and hooks/hooks.ts, so a page bundles only what it calls',
    )
    .option(
      '--dedupe-queries',
      'Share concurrent identical GET calls in the generated client (each caller gets its own copy)',
    )
    .option(
      '--query-cache-ttl <ms>',
      'Cache successful browser GETs for this many milliseconds and share concurrent requests',
      parseQueryCacheTtl,
      0,
    )
    .option(
      '--skip-locale-parity',
      'Skip translation coverage check before generating i18n modules (warns; not recommended for CI)',
    )
    .option('--json', 'Output generated file list as JSON')
    .action(async (opts: UiGenerateOptions) => {
      let outDir: string;
      try {
        outDir = resolveGenerateOutDir(opts.outDir);
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }

      info('Loading @plumbus/ui generators...');
      const generators = await loadUiGenerators();
      const authTransport = resolveAuthTransport(opts.authTransport);

      info('Discovering capabilities and flows...');
      const resources = await discoverResources();
      enforceLocaleParity(resources.translations, opts.skipLocaleParity);
      const outputRoot = resolvePath(outDir);
      info(`Writing UI modules to ${outDir}`);

      // Auto-migrate legacy structure before writing new files
      const migration = migrateUiLegacyStructure(outputRoot);
      printMigrationSummary(migration);

      const files = generateUiModuleFiles(
        resources.capabilities,
        resources.flows,
        generators,
        { ...opts, authTransport },
        '',
        resources.translations,
      );
      const written = writeGeneratedFiles(outputRoot, files);

      if (opts.json) {
        console.log(JSON.stringify({ generated: written }, null, 2));
        return;
      }

      for (const file of written) {
        success(`Generated ${path.relative(process.cwd(), file)}`);
      }
    });

  ui.command('deps')
    .description(
      'Check that the app takes the packages @plumbus/ui supplies (Next.js, React, Tailwind, TypeScript) from it',
    )
    .option('--json', 'Output the report as JSON')
    .action((opts: { json?: boolean }) => {
      const report = checkUiProvidedPackages();
      if (opts.json) {
        console.log(JSON.stringify(report, null, 2));
      } else if (report.status === 'skip') {
        info('@plumbus/ui is not installed; nothing to check');
      } else if (report.status === 'ok') {
        success(`The app takes ${report.provided.join(', ')} from @plumbus/ui`);
      } else {
        for (const issue of report.issues) console.error(`✗ ${issue}`);
      }
      if (report.status === 'fail') process.exit(1);
    });

  ui.command('nextjs [output-dir]')
    .description('Scaffold a Next.js frontend wired to generated Plumbus UI modules')
    .option('--app-name <name>', 'Application name used in the generated Next.js app')
    .option(
      '--api-base-url <url>',
      'Absolute API base URL (required unless NEXT_PUBLIC_API_BASE_URL or API_BASE_URL is set)',
    )
    .option('--base-url <url>', 'Client base URL used by generated frontend modules')
    .option('--auth-provider <provider>', 'Auth provider for generated auth helpers', 'jwt')
    .option(
      '--auth-transport <transport>',
      'Auth credential transport for generated modules: session (default, HttpOnly cookie) or bearer (token in localStorage)',
    )
    .option('--token-key <key>', 'Storage key for generated auth helpers')
    .option('--multi-tenant', 'Include tenant helpers in generated auth module')
    .option('--include-jsdoc', 'Emit JSDoc comments in generated client and hook modules')
    .option('--no-auth', 'Disable auth wiring in the generated Next.js app')
    .option('--force', 'Overwrite existing scaffold files (page.tsx, layout.tsx, etc.)')
    .option(
      '--skip-locale-parity',
      'Skip translation coverage check before generating i18n modules (warns; not recommended for CI)',
    )
    .option('--json', 'Output generated file list as JSON')
    .action(async (outputDir: string | undefined, opts: UiNextjsOptions) => {
      let apiBaseUrl: string;
      try {
        apiBaseUrl = resolveUiApiBaseUrl(opts.apiBaseUrl);
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }

      info('Loading @plumbus/ui generators...');
      const generators = await loadUiGenerators();
      const authTransport = resolveAuthTransport(opts.authTransport);

      info('Discovering capabilities and flows...');
      const resources = await discoverResources();
      enforceLocaleParity(resources.translations, opts.skipLocaleParity);
      const appName = opts.appName ?? path.basename(process.cwd());
      const outputRoot = resolvePath(outputDir ?? 'frontend');

      // Auto-migrate legacy structure before writing new files
      const migration = migrateUiLegacyStructure(outputRoot);
      printMigrationSummary(migration);

      // Generate template scaffold files (page.tsx, layout.tsx, login, signup, etc.)
      const templateFiles = generators.generateNextjsTemplate(
        {
          appName,
          auth: opts.auth,
          authTransport,
          apiBaseUrl,
        },
        resources.capabilities,
      );

      // Generate contract-derived module files (client.ts, hooks.ts, auth.ts, form-hints.ts, i18n)
      const moduleFiles = generateUiModuleFiles(
        resources.capabilities,
        resources.flows,
        generators,
        { ...opts, baseUrl: opts.baseUrl, authTransport },
        '',
        resources.translations,
      );

      // Module files are always regenerated — they are derived from contracts
      const written = writeGeneratedFiles(outputRoot, [...moduleFiles, nextEnvTypesFile()]);

      // Scaffold files are protected: skip if they already exist, unless --force
      const scaffold = writeScaffoldFiles(outputRoot, templateFiles, opts.force);
      written.push(...scaffold.written);

      if (opts.json) {
        console.log(JSON.stringify({ generated: written, skipped: scaffold.skipped }, null, 2));
        return;
      }

      for (const file of written) {
        success(`Generated ${path.relative(process.cwd(), file)}`);
      }

      if (scaffold.skipped.length > 0) {
        warn('');
        warn(
          `Skipped ${scaffold.skipped.length} existing scaffold file(s) to avoid overwriting custom code:`,
        );
        for (const file of scaffold.skipped) {
          warn(`  ⊘ ${path.relative(process.cwd(), file)}`);
        }
        warn('');
        warn('To overwrite these files, re-run with --force');
      }
    });

  // ── plumbus ui e2e ──
  ui.command('e2e [output-dir]')
    .description('Scaffold vitest + Playwright E2E test files by scanning the frontend pages')
    .option('--frontend-dir <dir>', 'Frontend directory to scan for pages', 'frontend')
    .option('--base-url <url>', 'Frontend base URL (required unless E2E_BASE_URL is set)')
    .action(
      async (outputDir: string | undefined, opts: { frontendDir: string; baseUrl?: string }) => {
        let baseUrl: string;
        try {
          baseUrl = resolveE2eBaseUrl(opts.baseUrl);
        } catch (err) {
          console.error(err instanceof Error ? err.message : String(err));
          process.exit(1);
        }

        const frontendDir = resolvePath(opts.frontendDir);
        const outRoot = resolvePath(outputDir ?? path.join(opts.frontendDir, 'e2e'));

        info('Scanning frontend pages for ActionPanel usage...');
        const pages = discoverFrontendPages(frontendDir);

        if (pages.length === 0) {
          info('No pages with ActionPanel forms found.');
          return;
        }

        // Generate vitest e2e config
        const configContent = generateE2EVitestConfig(baseUrl);
        writeFile(path.join(outRoot, 'vitest.config.e2e.ts'), configContent);
        success(`Generated vitest.config.e2e.ts`);

        // Generate test files
        for (const page of pages) {
          const testContent = generateE2ETest(page);
          const testPath = path.join(outRoot, `${page.route.replace(/^\//, '') || 'home'}.e2e.ts`);
          writeFile(testPath, testContent);
          success(`Generated ${path.relative(process.cwd(), testPath)}`);
        }

        info(`\nE2E tests generated in ${path.relative(process.cwd(), outRoot)}`);
        info(
          `Run with: plumbus e2e --config ${path.relative(process.cwd(), path.join(outRoot, 'vitest.config.e2e.ts'))}`,
        );
      },
    );
}
