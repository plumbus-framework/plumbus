import * as fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  type CreateOptions,
  generateProjectStructure,
  UI_PROVIDED_PACKAGES,
} from '../commands/create.js';

describe('plumbus create', () => {
  it('generates standard project files', () => {
    const files = generateProjectStructure('MyApp', {});
    expect(files.has('package.json')).toBe(true);
    expect(files.has('tsconfig.json')).toBe(true);
    expect(files.has('config/app.config.ts')).toBe(true);
    expect(files.has('config/ai.config.ts')).toBe(true);
    expect(files.has('README.md')).toBe(true);
    expect(files.has('.gitignore')).toBe(true);
    expect(files.has('.env.example')).toBe(true);
    expect(files.has('biome.json')).toBe(true);
    expect(files.has('.vscode/settings.json')).toBe(true);
  });

  it('creates app directory stubs', () => {
    const files = generateProjectStructure('MyApp', {});
    expect(files.has('app/capabilities/.gitkeep')).toBe(true);
    expect(files.has('app/entities/.gitkeep')).toBe(true);
    expect(files.has('app/flows/.gitkeep')).toBe(true);
    expect(files.has('app/events/.gitkeep')).toBe(true);
    expect(files.has('app/prompts/.gitkeep')).toBe(true);
  });

  it('uses kebab-case for app name in package.json', () => {
    const files = generateProjectStructure('MyAwesomeApp', {});
    const pkg = JSON.parse(files.get('package.json') ?? '{}');
    expect(pkg.name).toBe('my-awesome-app');
  });

  it('includes AI provider config when specified', () => {
    const opts: CreateOptions = { ai: 'anthropic' };
    const files = generateProjectStructure('App', opts);
    const config = files.get('config/app.config.ts') ?? '';
    expect(config).toContain('anthropic');
  });

  it('includes compliance profiles when specified', () => {
    const opts: CreateOptions = { compliance: 'gdpr,soc2' };
    const files = generateProjectStructure('App', opts);
    const config = files.get('config/app.config.ts') ?? '';
    expect(config).toContain('gdpr');
    expect(config).toContain('soc2');
  });

  it('includes database name from app name', () => {
    const files = generateProjectStructure('OrderService', {});
    const config = files.get('config/app.config.ts') ?? '';
    expect(config).toContain('order-service');
  });

  it('generates tsconfig with app and config in include', () => {
    const files = generateProjectStructure('MyApp', {});
    const tsconfig = JSON.parse(files.get('tsconfig.json') ?? '{}');
    expect(tsconfig.include).toEqual(['app', 'config']);
    expect(tsconfig.compilerOptions.rootDir).toBeUndefined();
  });

  it('generates biome.json with Biome 2.x linter, formatter, and files.includes config', () => {
    const files = generateProjectStructure('MyApp', {});
    const biome = JSON.parse(files.get('biome.json') ?? '{}');
    expect(biome.$schema).toContain('/schemas/2.4.6/');
    expect(biome.linter.enabled).toBe(true);
    expect(biome.formatter.enabled).toBe(true);
    expect(biome.formatter.indentStyle).toBe('space');
    expect(biome.files.ignore).toBeUndefined();
    expect(biome.files.includes).toContain('!**/node_modules');
  });

  it('includes @biomejs/biome in devDependencies', () => {
    const files = generateProjectStructure('MyApp', {});
    const pkg = JSON.parse(files.get('package.json') ?? '{}');
    expect(pkg.devDependencies['@biomejs/biome']).toBeDefined();
  });

  it('includes lint and format scripts', () => {
    const files = generateProjectStructure('MyApp', {});
    const pkg = JSON.parse(files.get('package.json') ?? '{}');
    expect(pkg.scripts.lint).toBeDefined();
    expect(pkg.scripts.format).toBeDefined();
    expect(pkg.scripts['format:check']).toBeDefined();
  });

  it('generates .vscode/settings.json with biome formatter', () => {
    const files = generateProjectStructure('MyApp', {});
    const settings = JSON.parse(files.get('.vscode/settings.json') ?? '{}');
    expect(settings['editor.defaultFormatter']).toBe('biomejs.biome');
    expect(settings['editor.formatOnSave']).toBe(true);
  });

  it('flat mode is unchanged when monorepo is not set', () => {
    const files = generateProjectStructure('MyApp', {});
    expect(files.has('app/capabilities/.gitkeep')).toBe(true);
    expect(files.has('pnpm-workspace.yaml')).toBe(false);
    expect(files.has('backend/package.json')).toBe(false);
    expect(files.has('.github/workflows/ci.yml')).toBe(false);
  });

  it('follows consumer dependency policy (no direct zod/vitest, plumbus test, Biome 2.x)', () => {
    const files = generateProjectStructure('MyApp', {});
    const pkg = JSON.parse(files.get('package.json') ?? '{}');
    expect(pkg.scripts.test).toBe('plumbus test');
    const { version } = JSON.parse(
      fs.readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'),
    ) as { version: string };
    expect(pkg.dependencies['@plumbus/core']).toBe(`^${version}`);
    expect(pkg.dependencies.zod).toBeUndefined();
    expect(pkg.devDependencies.vitest).toBeUndefined();
    expect(pkg.devDependencies['@biomejs/biome']).toMatch(/^\^2\./);
  });

  it('scaffolds .github/workflows/ci.yml when --ci is set', () => {
    const files = generateProjectStructure('MyApp', { ci: true });
    const ci = files.get('.github/workflows/ci.yml') ?? '';
    expect(ci).toContain('cancel-in-progress: true');
    expect(ci).toContain('pnpm install --frozen-lockfile');
    expect(ci).toContain('pnpm verify --json');
    expect(ci).not.toContain('pnpm verify -- --json');
  });
});

describe('plumbus create --monorepo', () => {
  it('generates pnpm-workspace.yaml', () => {
    const files = generateProjectStructure('MyApp', { monorepo: true });
    expect(files.has('pnpm-workspace.yaml')).toBe(true);
    const yaml = files.get('pnpm-workspace.yaml') ?? '';
    expect(yaml).toContain('"backend"');
    expect(yaml).toContain('"frontend"');
    expect(yaml).toContain('"libs/*"');
  });

  it('hoists the packages @plumbus/ui supplies, so the frontend never declares them', () => {
    const files = generateProjectStructure('MyApp', { monorepo: true });
    const yaml = files.get('pnpm-workspace.yaml') ?? '';
    expect(yaml).toContain('publicHoistPattern:');
    for (const name of UI_PROVIDED_PACKAGES) {
      expect(yaml).toContain(name.startsWith('@') ? `  - '${name}'` : `  - ${name}`);
    }
    const pkg = JSON.parse(files.get('frontend/package.json') ?? '{}');
    for (const name of [
      'next',
      'react',
      'react-dom',
      '@types/react',
      '@types/react-dom',
      'tailwindcss',
    ]) {
      expect(pkg.dependencies?.[name]).toBeUndefined();
      expect(pkg.devDependencies?.[name]).toBeUndefined();
    }
  });

  it('generates root workspace package.json', () => {
    const files = generateProjectStructure('MyApp', { monorepo: true });
    const pkg = JSON.parse(files.get('package.json') ?? '{}');
    expect(pkg.name).toBe('my-app');
    expect(pkg.private).toBe(true);
    expect(pkg.scripts.build).toContain('pnpm -r');
  });

  it('generates tsconfig.base.json at root', () => {
    const files = generateProjectStructure('MyApp', { monorepo: true });
    expect(files.has('tsconfig.base.json')).toBe(true);
    const tsconfig = JSON.parse(files.get('tsconfig.base.json') ?? '{}');
    expect(tsconfig.compilerOptions.strict).toBe(true);
  });

  it('generates backend package with correct deps', () => {
    const files = generateProjectStructure('MyApp', { monorepo: true });
    expect(files.has('backend/package.json')).toBe(true);
    const pkg = JSON.parse(files.get('backend/package.json') ?? '{}');
    expect(pkg.name).toBe('@my-app/backend');
    expect(pkg.dependencies['@plumbus/core']).toBeDefined();
    expect(pkg.dependencies['@my-app/shared']).toBe('workspace:*');
    expect(pkg.devDependencies['@biomejs/biome']).toBeDefined();
  });

  it('generates backend app directory stubs', () => {
    const files = generateProjectStructure('MyApp', { monorepo: true });
    expect(files.has('backend/app/capabilities/.gitkeep')).toBe(true);
    expect(files.has('backend/app/entities/.gitkeep')).toBe(true);
    expect(files.has('backend/app/flows/.gitkeep')).toBe(true);
    expect(files.has('backend/app/events/.gitkeep')).toBe(true);
    expect(files.has('backend/app/prompts/.gitkeep')).toBe(true);
    expect(files.has('backend/app/compliance/overrides/.gitkeep')).toBe(true);
  });

  it('generates backend config files', () => {
    const files = generateProjectStructure('MyApp', { monorepo: true });
    expect(files.has('backend/config/app.config.ts')).toBe(true);
    expect(files.has('backend/config/ai.config.ts')).toBe(true);
  });

  it('generates backend tsconfig extending base', () => {
    const files = generateProjectStructure('MyApp', { monorepo: true });
    const tsconfig = JSON.parse(files.get('backend/tsconfig.json') ?? '{}');
    expect(tsconfig.extends).toBe('../tsconfig.base.json');
    expect(tsconfig.include).toEqual(['app', 'config']);
  });

  it('generates frontend package with shared dep', () => {
    const files = generateProjectStructure('MyApp', { monorepo: true });
    expect(files.has('frontend/package.json')).toBe(true);
    const pkg = JSON.parse(files.get('frontend/package.json') ?? '{}');
    expect(pkg.name).toBe('@my-app/frontend');
    expect(pkg.dependencies['@my-app/shared']).toBe('workspace:*');
    expect(pkg.devDependencies['@biomejs/biome']).toBeDefined();
  });

  it('generates frontend src placeholder', () => {
    const files = generateProjectStructure('MyApp', { monorepo: true });
    expect(files.has('frontend/src/.gitkeep')).toBe(true);
  });

  it('generates shared libs package', () => {
    const files = generateProjectStructure('MyApp', { monorepo: true });
    expect(files.has('libs/shared/package.json')).toBe(true);
    const pkg = JSON.parse(files.get('libs/shared/package.json') ?? '{}');
    expect(pkg.name).toBe('@my-app/shared');
  });

  it('generates shared types placeholder', () => {
    const files = generateProjectStructure('MyApp', { monorepo: true });
    expect(files.has('libs/shared/types/.gitkeep')).toBe(true);
  });

  it('does not generate flat app/ stubs', () => {
    const files = generateProjectStructure('MyApp', { monorepo: true });
    expect(files.has('app/capabilities/.gitkeep')).toBe(false);
    expect(files.has('tsconfig.json')).toBe(false);
  });

  it('includes common root files', () => {
    const files = generateProjectStructure('MyApp', { monorepo: true });
    expect(files.has('.gitignore')).toBe(true);
    expect(files.has('backend/.env.example')).toBe(true);
    expect(files.has('biome.json')).toBe(true);
    expect(files.has('README.md')).toBe(true);
    expect(files.has('.vscode/settings.json')).toBe(true);
  });

  it('places .env.example in backend/ not root', () => {
    const files = generateProjectStructure('MyApp', { monorepo: true });
    expect(files.has('backend/.env.example')).toBe(true);
    expect(files.has('.env.example')).toBe(false);
  });

  it('uses **/.plumbus/generated/ glob in .gitignore', () => {
    const files = generateProjectStructure('MyApp', { monorepo: true });
    const gitignore = files.get('.gitignore') ?? '';
    expect(gitignore).toContain('**/.plumbus/generated/');
  });

  it('scaffolds monorepo backend without direct zod/vitest and supports --ci', () => {
    const files = generateProjectStructure('MyApp', { monorepo: true, ci: true });
    const backendPkg = JSON.parse(files.get('backend/package.json') ?? '{}');
    expect(backendPkg.scripts.test).toBe('plumbus test');
    expect(backendPkg.dependencies.zod).toBeUndefined();
    expect(backendPkg.devDependencies.vitest).toBeUndefined();
    expect(backendPkg.devDependencies['@biomejs/biome']).toMatch(/^\^2\./);

    const ci = files.get('.github/workflows/ci.yml') ?? '';
    expect(ci).toContain('pnpm --filter "./backend" run verify --json');
    expect(ci).not.toContain('-- --json');
    const biome = JSON.parse(files.get('biome.json') ?? '{}');
    expect(biome.files.ignore).toBeUndefined();
    expect(biome.files.includes).toContain('!**/node_modules');
  });
});
