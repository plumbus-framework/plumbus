// ── plumbus create <app-name> ──
// Interactive project scaffolding

import { createRequire } from 'node:module';
import { z } from 'zod';
import { createErrorService } from '../../errors/index.js';
import { assertScaffoldName } from '../scaffold-validation.js';
import type { Command } from 'commander';
import { execSync } from 'node:child_process';
import * as path from 'node:path';
import { error, exists, info, success, toKebabCase, warn, writeFile } from '../utils.js';

/** A new app depends on the release line of the CLI that created it. */
function cliVersion(): string {
  const require = createRequire(import.meta.url);
  return (require('../../../package.json') as { version: string }).version;
}

export interface CreateOptions {
  database?: string;
  auth?: string;
  ai?: string;
  compliance?: string;
  git?: boolean;
  skipInstall?: boolean;
  monorepo?: boolean;
  ci?: boolean;
}

function generateCiWorkflow(monorepo: boolean): string {
  const verifyCmd = monorepo ? 'pnpm --filter "./backend" run verify --json' : 'pnpm verify --json';
  const setup = `      - uses: actions/checkout@v4
      - uses: pnpm/action-setup@v4
        with:
          version: 10.32.0
      - uses: actions/setup-node@v4
        with:
          node-version: 24
          cache: pnpm
      - run: pnpm install --frozen-lockfile`;
  return `name: CI

on:
  push:
    branches: [main]
  pull_request:

concurrency:
  group: ci-\${{ github.workflow }}-\${{ github.ref }}
  cancel-in-progress: true

jobs:
  checks:
    runs-on: ubuntu-latest
    steps:
${setup}
      - run: pnpm lint
      - run: pnpm format:check
      - run: pnpm typecheck
      - run: ${verifyCmd}

  test:
    runs-on: ubuntu-latest
    steps:
${setup}
      - run: pnpm test
`;
}

function validateCreateInputs(appName: string, options: CreateOptions): void {
  assertScaffoldName(appName);
  const identifier = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]*$/);
  if (
    !z
      .object({
        database: identifier.optional(),
        auth: identifier.optional(),
        ai: identifier.optional(),
      })
      .safeParse(options).success ||
    (options.compliance != null &&
      !z.array(identifier).safeParse(options.compliance.split(',').map((value) => value.trim()))
        .success)
  ) {
    throw createErrorService().validation('Invalid scaffold provider or compliance identifier');
  }
}

const biomeConfig = JSON.stringify(
  {
    $schema: 'https://biomejs.dev/schemas/2.4.6/schema.json',
    linter: { enabled: true, rules: { recommended: true } },
    formatter: { enabled: true, indentStyle: 'space', indentWidth: 2, lineWidth: 100 },
    files: {
      includes: ['**', '!**/node_modules', '!**/dist', '!**/.plumbus/generated'],
    },
  },
  null,
  2,
);
const editorSettings = JSON.stringify(
  {
    'editor.defaultFormatter': 'biomejs.biome',
    'editor.formatOnSave': true,
    'editor.codeActionsOnSave': { 'quickfix.biome': 'explicit' },
  },
  null,
  2,
);

function envExample(kebab: string): string {
  return `DB_HOST=localhost
DB_PORT=5432
DB_NAME=${kebab}
DB_USER=postgres
DB_PASSWORD=
QUEUE_HOST=localhost
QUEUE_PORT=6379
AI_API_KEY=
`;
}

function backendPackage(kebab: string, monorepo: boolean): string {
  return JSON.stringify(
    {
      name: monorepo ? `@${kebab}/backend` : kebab,
      version: '0.1.0',
      type: 'module',
      scripts: {
        dev: 'plumbus dev',
        build: 'tsc -b',
        test: 'plumbus test',
        typecheck: 'tsc --noEmit',
        lint: 'biome lint ./app',
        format: 'biome format --write ./app',
        'format:check': 'biome format ./app',
        'migrate:generate': 'plumbus migrate generate',
        'migrate:apply': 'plumbus migrate apply',
        verify: 'plumbus verify',
      },
      dependencies: {
        '@plumbus/core': `^${cliVersion()}`,
        ...(monorepo ? { [`@${kebab}/shared`]: 'workspace:*' } : {}),
      },
      devDependencies: {
        '@biomejs/biome': '^2.4.6',
        typescript: '^5.7.0',
        '@types/node': '^22.0.0',
      },
    },
    null,
    2,
  );
}

function baseTsConfig(monorepo: boolean): string {
  return JSON.stringify(
    {
      compilerOptions: {
        target: 'ES2022',
        module: 'Node16',
        moduleResolution: 'Node16',
        strict: true,
        esModuleInterop: true,
        ...(!monorepo && { outDir: 'dist' }),
        declaration: true,
        declarationMap: true,
        sourceMap: true,
        noUnusedLocals: true,
        noUnusedParameters: true,
        noUncheckedIndexedAccess: true,
      },
      ...(!monorepo && { include: ['app', 'config'] }),
      exclude: ['node_modules', 'dist'],
    },
    null,
    2,
  );
}

function addAppFiles(files: Map<string, string>, kebab: string, options: CreateOptions): void {
  const prefix = options.monorepo ? 'backend/' : '';
  // App config
  const complianceArr = options.compliance
    ? options.compliance.split(',').map((c) => `"${c.trim()}"`)
    : [];

  files.set(
    `${prefix}config/app.config.ts`,
    `import type { PlumbusConfig } from "@plumbus/core";

export const config: PlumbusConfig = {
  environment: "development",
  database: {
    host: process.env["DB_HOST"] ?? "localhost",
    port: Number(process.env["DB_PORT"] ?? 5432),
    database: process.env["DB_NAME"] ?? "${kebab}",
    user: process.env["DB_USER"] ?? "postgres",
    password: process.env["DB_PASSWORD"] ?? "",
  },
  queue: {
    host: process.env["QUEUE_HOST"] ?? "localhost",
    port: Number(process.env["QUEUE_PORT"] ?? 6379),
  },
  auth: {
    provider: "${options.auth ?? 'jwt'}",
  },${options.ai ? `\n  ai: {\n    provider: "${options.ai}",\n    apiKey: process.env["AI_API_KEY"] ?? "",\n  },` : ''}${complianceArr.length > 0 ? `\n  complianceProfiles: [${complianceArr.join(', ')}],` : ''}
};
`,
  );

  // AI config
  files.set(
    `${prefix}config/ai.config.ts`,
    `// AI provider configuration
export const aiConfig = {
  provider: "${options.ai ?? 'openai'}",
  defaultModel: "gpt-4o-mini",
  embeddingModel: "text-embedding-3-small",
};
`,
  );

  // Directory stubs
  files.set(`${prefix}app/capabilities/.gitkeep`, '');
  files.set(`${prefix}app/entities/.gitkeep`, '');
  files.set(`${prefix}app/flows/.gitkeep`, '');
  files.set(`${prefix}app/events/.gitkeep`, '');
  files.set(`${prefix}app/prompts/.gitkeep`, '');
  files.set(`${prefix}app/compliance/overrides/.gitkeep`, '');
}

/** Generate the repository directory structure for a new Plumbus app */
export function generateProjectStructure(
  appName: string,
  options: CreateOptions,
): Map<string, string> {
  validateCreateInputs(appName, options);
  if (options.monorepo) {
    return generateMonorepoStructure(appName, options);
  }

  const files = new Map<string, string>();

  const kebab = toKebabCase(appName);
  files.set('package.json', backendPackage(kebab, false));
  files.set('tsconfig.json', baseTsConfig(false));
  addAppFiles(files, kebab, options);

  // .gitignore
  files.set(
    '.gitignore',
    `node_modules/
dist/
.plumbus/generated/
.env
*.log
`,
  );

  files.set('biome.json', biomeConfig);
  files.set('.vscode/settings.json', editorSettings);
  files.set('.env.example', envExample(kebab));

  // README
  files.set(
    'README.md',
    `# ${appName}

Built with [Plumbus Framework](https://github.com/plumbus-framework/plumbus).

## Getting Started

\`\`\`bash
pnpm install
plumbus doctor        # check environment
plumbus migrate apply # run database migrations
plumbus dev           # start development server
\`\`\`

## Project Structure

\`\`\`
app/
  capabilities/   # Business logic (defineCapability)
  entities/       # Data models (defineEntity)
  flows/          # Multi-step workflows (defineFlow)
  events/         # Domain events (defineEvent)
  prompts/        # AI prompts (definePrompt)
config/
  app.config.ts   # Framework configuration
  ai.config.ts    # AI provider configuration
\`\`\`
`,
  );

  if (options.ci) {
    files.set('.github/workflows/ci.yml', generateCiWorkflow(false));
  }

  return files;
}

/** Generate a pnpm-workspace monorepo with backend, frontend, and shared libs */
function generateMonorepoStructure(appName: string, options: CreateOptions): Map<string, string> {
  const files = new Map<string, string>();
  const kebab = toKebabCase(appName);

  // ── Root workspace files ──

  files.set('pnpm-workspace.yaml', 'packages:\n  - "backend"\n  - "frontend"\n  - "libs/*"\n');

  files.set(
    'package.json',
    JSON.stringify(
      {
        name: kebab,
        version: '0.1.0',
        private: true,
        scripts: {
          dev: `pnpm --filter @${kebab}/backend run dev`,
          build: 'pnpm -r run build',
          test: 'pnpm -r run test',
          typecheck: 'pnpm -r run typecheck',
          lint: 'pnpm -r run lint',
          format: 'pnpm -r run format',
          'format:check': 'pnpm -r run format:check',
        },
      },
      null,
      2,
    ),
  );

  files.set('tsconfig.base.json', baseTsConfig(true));

  files.set('biome.json', biomeConfig);

  files.set(
    '.gitignore',
    `node_modules/
dist/
**/.plumbus/generated/
.env
*.log
`,
  );

  files.set('backend/.env.example', envExample(kebab));

  files.set('.vscode/settings.json', editorSettings);

  files.set(
    'README.md',
    `# ${appName}

Built with [Plumbus Framework](https://github.com/plumbus-framework/plumbus).

## Getting Started

\`\`\`bash
pnpm install
plumbus doctor        # check environment
plumbus migrate apply # run database migrations
plumbus dev           # start development server
\`\`\`

## Project Structure

\`\`\`
backend/          # Plumbus application (capabilities, entities, flows, events, prompts)
frontend/         # Next.js frontend (scaffolded via plumbus ui nextjs)
libs/shared/      # Shared type definitions (generated by plumbus generate)
\`\`\`
`,
  );

  // ── Backend package ──

  files.set('backend/package.json', backendPackage(kebab, true));

  files.set(
    'backend/tsconfig.json',
    JSON.stringify(
      {
        extends: '../tsconfig.base.json',
        compilerOptions: { outDir: 'dist' },
        include: ['app', 'config'],
      },
      null,
      2,
    ),
  );

  addAppFiles(files, kebab, options);

  // ── Frontend package ──

  files.set(
    'frontend/package.json',
    JSON.stringify(
      {
        name: `@${kebab}/frontend`,
        version: '0.1.0',
        type: 'module',
        scripts: {
          dev: 'next dev',
          build: 'next build',
          typecheck: 'tsc --noEmit',
          lint: 'biome lint ./app',
          format: 'biome format --write ./app',
          'format:check': 'biome format ./app',
        },
        dependencies: {
          [`@${kebab}/shared`]: 'workspace:*',
        },
        devDependencies: {
          '@biomejs/biome': '^2.4.6',
          typescript: '^5.7.0',
        },
      },
      null,
      2,
    ),
  );

  files.set(
    'frontend/tsconfig.json',
    JSON.stringify(
      {
        extends: '../tsconfig.base.json',
        compilerOptions: { outDir: 'dist' },
        include: ['app', 'lib', 'hooks', 'src'],
      },
      null,
      2,
    ),
  );

  files.set('frontend/src/.gitkeep', '');

  // ── Shared libs package ──

  files.set(
    'libs/shared/package.json',
    JSON.stringify(
      {
        name: `@${kebab}/shared`,
        version: '0.1.0',
        type: 'module',
        main: 'types/index.ts',
        scripts: {
          typecheck: 'tsc --noEmit',
        },
      },
      null,
      2,
    ),
  );

  files.set(
    'libs/shared/tsconfig.json',
    JSON.stringify(
      {
        extends: '../../tsconfig.base.json',
        compilerOptions: { outDir: 'dist' },
        include: ['types'],
      },
      null,
      2,
    ),
  );

  files.set('libs/shared/types/.gitkeep', '');

  if (options.ci) {
    files.set('.github/workflows/ci.yml', generateCiWorkflow(true));
  }

  return files;
}

export function registerCreateCommand(program: Command): void {
  program
    .command('create <app-name>')
    .description('Create a new Plumbus application')
    .option('--database <type>', 'Database type', 'postgresql')
    .option('--auth <provider>', 'Auth provider', 'jwt')
    .option('--ai <provider>', 'AI provider', 'openai')
    .option('--compliance <profiles>', 'Compliance profiles (comma-separated)')
    .option(
      '--monorepo',
      'Scaffold a pnpm-workspace monorepo with backend, frontend, and shared libs',
    )
    .option('--ci', 'Scaffold a starter GitHub Actions CI workflow (.github/workflows/ci.yml)')
    .option('--git', 'Initialize a git repository')
    .option('--skip-install', 'Skip dependency installation')
    .action(async (appName: string, opts: CreateOptions) => {
      validateCreateInputs(appName, opts);
      const targetDir = path.resolve(process.cwd(), toKebabCase(appName));

      if (exists(targetDir)) {
        error(`Directory "${toKebabCase(appName)}" already exists`);
        process.exit(1);
      }

      info(`Creating Plumbus app: ${appName}`);
      const files = generateProjectStructure(appName, opts);

      for (const [filePath, content] of files) {
        writeFile(path.join(targetDir, filePath), content);
      }

      success(`Project created at ${targetDir}`);

      // Git initialization (only when explicitly requested with --git)
      if (opts.git) {
        try {
          execSync('git init', { cwd: targetDir, stdio: 'pipe' });
          execSync('git add -A', { cwd: targetDir, stdio: 'pipe' });
          execSync('git commit -m "Initial commit from plumbus create"', {
            cwd: targetDir,
            stdio: 'pipe',
          });
          success('Initialized git repository');
        } catch {
          warn('Git initialization failed (git may not be installed)');
        }
      }

      // Dependency installation
      if (!opts.skipInstall) {
        info('Installing dependencies...');
        try {
          execSync('pnpm install', { cwd: targetDir, stdio: 'inherit' });
          success('Dependencies installed');
        } catch {
          warn('Dependency installation failed. Run `pnpm install` manually.');
        }
      }

      info('Run `plumbus init` inside the project to set up AI agent wiring.');
    });
}
