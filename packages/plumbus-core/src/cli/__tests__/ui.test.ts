import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { CapabilityContract } from '../../types/capability.js';
import type { FlowDefinition } from '../../types/flow.js';
import type { TranslationDefinition } from '../../types/translation.js';
import { resolveVitest } from '../commands/test.js';
import {
  enforceLocaleParity,
  generateE2EVitestConfig,
  generateNextjsAppFiles,
  generateUiModuleFiles,
  resolveE2eBaseUrl,
  resolveGenerateOutDir,
  resolveUiApiBaseUrl,
  type UiGeneratorModule,
} from '../commands/ui.js';

function mockCapability(overrides: Partial<CapabilityContract> = {}): CapabilityContract {
  return {
    name: 'getUser',
    kind: 'query',
    domain: 'users',
    input: z.object({ id: z.string() }),
    output: z.object({ id: z.string() }),
    effects: { data: [], events: [], external: [], ai: false },
    handler: async () => ({ id: 'user-1' }),
    ...overrides,
  } as CapabilityContract;
}

function mockFlow(overrides: Partial<FlowDefinition> = {}): FlowDefinition {
  return {
    name: 'syncProfile',
    domain: 'users',
    input: z.object({ userId: z.string() }),
    steps: [],
    ...overrides,
  } as FlowDefinition;
}

function mockUiGenerators(): UiGeneratorModule {
  return {
    generateClientModule: () => 'client-module',
    generateHooksModule: () => 'hooks-module',
    generateAuthModule: () => 'auth-module',
    generateFormHintsModule: () => 'form-hints-module',
    generateNextjsTemplate: () => [
      { path: 'app/page.tsx', content: 'page-module' },
      { path: 'app/layout.tsx', content: 'layout-module' },
    ],
  };
}

const incompleteTranslations: TranslationDefinition[] = [
  {
    name: 'common',
    defaultLocale: 'en',
    locales: ['en', 'he'],
    messages: {
      en: { save: 'Save' },
      he: { save: '' },
    },
  },
];

describe('plumbus ui helpers', () => {
  it('generates UI module file entries', () => {
    const files = generateUiModuleFiles([mockCapability()], [mockFlow()], mockUiGenerators(), {
      baseUrl: '/api',
    });

    expect(files.map((file) => file.path)).toEqual([
      'lib/client.ts',
      'hooks/hooks.ts',
      'lib/auth.ts',
      'lib/form-hints.ts',
    ]);
  });

  it('passes only exposeAs api capabilities to client, hooks, and form-hint generators', () => {
    let clientCaps: CapabilityContract[] = [];
    let hookCaps: CapabilityContract[] = [];
    let formCaps: CapabilityContract[] = [];
    const generators: UiGeneratorModule = {
      ...mockUiGenerators(),
      generateClientModule: (caps) => {
        clientCaps = caps;
        return 'client-module';
      },
      generateHooksModule: (caps) => {
        hookCaps = caps;
        return 'hooks-module';
      },
      generateFormHintsModule: (caps) => {
        formCaps = caps;
        return 'form-hints-module';
      },
    };

    const http = mockCapability({ name: 'listUsers', exposeAs: ['api'] });
    const operator = mockCapability({ name: 'closeTenant' });
    const mcpOnly = mockCapability({ name: 'agentTool', exposeAs: ['mcp'] });
    const event = mockCapability({
      name: 'onSomething',
      kind: 'eventHandler',
      exposeAs: ['api'],
    });

    generateUiModuleFiles([http, operator, mcpOnly, event], [], generators, {});

    expect(clientCaps.map((cap) => cap.name)).toEqual(['listUsers']);
    expect(hookCaps.map((cap) => cap.name)).toEqual(['listUsers']);
    expect(formCaps.map((cap) => cap.name)).toEqual(['listUsers']);
  });

  it('passes only exposeAs api capabilities to the split client and hooks generators', () => {
    let clientCaps: CapabilityContract[] = [];
    let hookCaps: CapabilityContract[] = [];
    const generators: UiGeneratorModule = {
      ...mockUiGenerators(),
      generateSplitClientFiles: (caps) => {
        clientCaps = caps;
        return [{ path: 'lib/client.ts', content: 'barrel' }];
      },
      generateSplitHooksFiles: (caps) => {
        hookCaps = caps;
        return [{ path: 'hooks/hooks.ts', content: 'barrel' }];
      },
    };
    const http = mockCapability({ name: 'listUsers', exposeAs: ['api'] });
    const operator = mockCapability({ name: 'closeTenant' });

    const files = generateUiModuleFiles([http, operator], [], generators, { splitClient: true });

    expect(clientCaps.map((cap) => cap.name)).toEqual(['listUsers']);
    expect(hookCaps.map((cap) => cap.name)).toEqual(['listUsers']);
    expect(files.map((file) => file.path)).toContain('lib/client.ts');
  });

  it('generates a Next.js scaffold with generated modules', () => {
    const files = generateNextjsAppFiles(
      'AcmeApp',
      [mockCapability()],
      [mockFlow()],
      mockUiGenerators(),
      { apiBaseUrl: 'https://api.example.com' },
    );

    const paths = files.map((file) => file.path);
    expect(paths).toContain('app/page.tsx');
    expect(paths).toContain('next-env.d.ts');
    expect(paths).toContain('lib/client.ts');
    expect(paths).toContain('hooks/hooks.ts');
    expect(paths).toContain('lib/auth.ts');
    expect(paths).toContain('lib/form-hints.ts');
  });

  it('separates template files from module files in nextjs output', () => {
    const files = generateNextjsAppFiles(
      'TestApp',
      [mockCapability()],
      [mockFlow()],
      mockUiGenerators(),
      { apiBaseUrl: 'https://api.example.com' },
    );

    // Template files (from generateNextjsTemplate)
    expect(files.map((f) => f.path)).toContain('app/page.tsx');
    expect(files.map((f) => f.path)).toContain('app/layout.tsx');

    // Module files (from generateUiModuleFiles) — always regenerated
    const moduleFiles = ['lib/client.ts', 'hooks/hooks.ts', 'lib/auth.ts', 'lib/form-hints.ts'];
    for (const modFile of moduleFiles) {
      expect(files.map((f) => f.path)).toContain(modFile);
    }
  });

  it('generates an E2E Vitest config without external imports', () => {
    const config = generateE2EVitestConfig('https://app.example.com');

    expect(config).toContain('export default {');
    expect(config).not.toContain('vitest/config');
    expect(config).toContain('maxWorkers: 1');
    expect(config).toContain('fileParallelism: false');
    expect(config).not.toContain('poolOptions');
  });

  it('discovers E2E tests without collecting the generated config as a test', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'plumbus-vitest-discovery-'));
    try {
      const configPath = path.join(directory, 'vitest.config.e2e.ts');
      fs.writeFileSync(configPath, generateE2EVitestConfig('http://localhost:3001'));
      fs.writeFileSync(
        path.join(directory, 'home.e2e.ts'),
        '// discovered without executing test code\n',
      );
      const output = execFileSync(
        process.execPath,
        [
          resolveVitest().bin,
          'list',
          '--config',
          configPath,
          '--configLoader',
          'runner',
          '--root',
          directory,
          '--filesOnly',
          '--json',
        ],
        { encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'] },
      );
      const files = JSON.parse(output) as unknown[];
      expect(files).toHaveLength(1);
      expect(output).toContain('home.e2e.ts');
      expect(output).not.toContain('vitest.config.e2e.ts');
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }, 15000);

  it('passes splitLocaleBundles to the translation generator', () => {
    const translations: TranslationDefinition[] = [
      {
        name: 'common',
        defaultLocale: 'en',
        locales: ['en', 'he'],
        messages: { en: { 'nav.home': 'Home' }, he: { 'nav.home': 'בית' } },
      },
    ];
    let capturedOptions: { splitLocaleBundles?: boolean } | undefined;
    const generators: UiGeneratorModule = {
      ...mockUiGenerators(),
      generateTranslationModule: (_defs, options) => {
        capturedOptions = options;
        return [{ path: 'i18n/messages.ts', content: 'messages-module' }];
      },
    };

    const files = generateUiModuleFiles(
      [],
      [],
      generators,
      { splitLocaleBundles: true },
      '',
      translations,
    );

    expect(capturedOptions?.splitLocaleBundles).toBe(true);
    expect(files.map((f) => f.path)).toContain('i18n/messages.ts');
  });

  it('passes authTransport to auth and client generators', () => {
    let authConfig: { transport?: string } | undefined;
    let clientConfig: { authTransport?: string } | undefined;
    const generators: UiGeneratorModule = {
      ...mockUiGenerators(),
      generateAuthModule: (config) => {
        authConfig = config;
        return 'auth-module';
      },
      generateClientModule: (_caps, _flows, config) => {
        clientConfig = config;
        return 'client-module';
      },
    };

    generateUiModuleFiles([], [], generators, { authTransport: 'session' });

    expect(authConfig?.transport).toBe('session');
    expect(clientConfig?.authTransport).toBe('session');
  });

  it('writes the split client and hooks with --split-client, and the single files without', () => {
    const generators: UiGeneratorModule = {
      ...mockUiGenerators(),
      generateSplitClientFiles: () => [
        { path: 'lib/client.ts', content: 'barrel' },
        { path: 'lib/client/getUser.ts', content: 'module' },
      ],
      generateSplitHooksFiles: () => [
        { path: 'hooks/hooks.ts', content: 'hooks-barrel' },
        { path: 'hooks/generated/useGetUser.ts', content: 'hook' },
      ],
    };
    const split = generateUiModuleFiles(
      [mockCapability()],
      [],
      generators,
      { splitClient: true },
      'frontend',
    );
    expect(split.map((f) => f.path)).toEqual(
      expect.arrayContaining([
        'frontend/lib/client.ts',
        'frontend/lib/client/getUser.ts',
        'frontend/hooks/generated/useGetUser.ts',
      ]),
    );
    expect(split.find((f) => f.path === 'frontend/lib/client.ts')?.content).toBe('barrel');
    const single = generateUiModuleFiles([mockCapability()], [], generators, {}, 'frontend');
    expect(single.find((f) => f.path === 'frontend/lib/client.ts')?.content).toBe('client-module');
    expect(single.some((f) => f.path.includes('lib/client/'))).toBe(false);
  });

  it('refuses --split-client and --dedupe-queries with a @plumbus/ui that cannot do them', () => {
    expect(() => generateUiModuleFiles([], [], mockUiGenerators(), { splitClient: true })).toThrow(
      /0\.10\.0-beta\.5/,
    );
    expect(() =>
      generateUiModuleFiles([], [], mockUiGenerators(), { dedupeQueries: true }),
    ).toThrow(/0\.10\.0-beta\.5/);
  });

  it('refuses --query-cache-ttl with a @plumbus/ui that has split client support but no queryCacheTtlMs marker', () => {
    const ui091: UiGeneratorModule = {
      ...mockUiGenerators(),
      generateSplitClientFiles: () => [],
      generateSplitHooksFiles: () => [],
    };
    expect(() => generateUiModuleFiles([], [], ui091, { queryCacheTtl: 2500 })).toThrow(
      /queryCacheTtlMs/,
    );
    expect(() => generateUiModuleFiles([], [], ui091, { lazyLocales: true })).toThrow(
      /--lazy-locales/,
    );
  });

  it('passes dedupeQueries, queryCacheTtl, serverMessages, and lazyLocales to the generators', () => {
    let clientConfig: { dedupeQueries?: boolean; queryCacheTtlMs?: number } | undefined;
    let translationOptions: { serverMessages?: boolean; lazyLocales?: boolean } | undefined;
    const generators: UiGeneratorModule = {
      ...mockUiGenerators(),
      supportsQueryCacheTtl: true,
      generateSplitClientFiles: () => [],
      generateSplitHooksFiles: () => [],
      generateClientModule: (_caps, _flows, config) => {
        clientConfig = config;
        return 'client-module';
      },
      generateTranslationModule: (_defs, options) => {
        translationOptions = options;
        return [];
      },
    };
    const translations: TranslationDefinition[] = [
      {
        name: 'common',
        defaultLocale: 'en',
        locales: ['en'],
        messages: { en: { 'nav.home': 'Home' } },
      },
    ];
    generateUiModuleFiles(
      [],
      [],
      generators,
      { dedupeQueries: true, queryCacheTtl: 2500, serverMessages: true, lazyLocales: true },
      '',
      translations,
    );
    expect(clientConfig?.dedupeQueries).toBe(true);
    expect(clientConfig?.queryCacheTtlMs).toBe(2500);
    expect(translationOptions?.serverMessages).toBe(true);
    expect(translationOptions?.lazyLocales).toBe(true);
  });
});

describe('resolveUiApiBaseUrl', () => {
  it('uses the explicit flag', () => {
    expect(resolveUiApiBaseUrl('https://api.example.com', {})).toBe('https://api.example.com');
  });

  it('strips trailing slashes', () => {
    expect(resolveUiApiBaseUrl('https://api.example.com/', {})).toBe('https://api.example.com');
  });

  it('falls back to NEXT_PUBLIC_API_BASE_URL', () => {
    expect(
      resolveUiApiBaseUrl(undefined, { NEXT_PUBLIC_API_BASE_URL: 'https://from-next.example.com' }),
    ).toBe('https://from-next.example.com');
  });

  it('falls back to API_BASE_URL', () => {
    expect(resolveUiApiBaseUrl(undefined, { API_BASE_URL: 'https://from-api.example.com' })).toBe(
      'https://from-api.example.com',
    );
  });

  it('prefers the flag over env', () => {
    expect(
      resolveUiApiBaseUrl('https://flag.example.com', { API_BASE_URL: 'https://env.example.com' }),
    ).toBe('https://flag.example.com');
  });

  it('prefers NEXT_PUBLIC_API_BASE_URL over API_BASE_URL', () => {
    expect(
      resolveUiApiBaseUrl(undefined, {
        NEXT_PUBLIC_API_BASE_URL: 'https://next.example.com',
        API_BASE_URL: 'https://api.example.com',
      }),
    ).toBe('https://next.example.com');
  });

  it('rejects missing values', () => {
    expect(() => resolveUiApiBaseUrl(undefined, {})).toThrow(/--api-base-url is required/);
  });

  it('rejects empty flag and empty env', () => {
    expect(() => resolveUiApiBaseUrl('  ', { API_BASE_URL: '' })).toThrow(
      /--api-base-url is required/,
    );
  });

  it('rejects non-http URLs', () => {
    expect(() => resolveUiApiBaseUrl('ftp://api.example.com', {})).toThrow(/http/);
  });

  it('rejects relative URLs', () => {
    expect(() => resolveUiApiBaseUrl('/api', {})).toThrow(/absolute/);
  });
});

describe('resolveE2eBaseUrl', () => {
  it('uses the explicit flag', () => {
    expect(resolveE2eBaseUrl('https://app.example.com', {})).toBe('https://app.example.com');
  });

  it('falls back to E2E_BASE_URL', () => {
    expect(resolveE2eBaseUrl(undefined, { E2E_BASE_URL: 'https://e2e.example.com' })).toBe(
      'https://e2e.example.com',
    );
  });

  it('rejects missing values', () => {
    expect(() => resolveE2eBaseUrl(undefined, {})).toThrow(/--base-url is required/);
  });
});

describe('resolveGenerateOutDir', () => {
  const tmpDirs: string[] = [];

  function makeTmpDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plumbus-ui-outdir-'));
    tmpDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tmpDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    tmpDirs.length = 0;
  });

  it('uses an explicit --out-dir, including .plumbus/generated/ui', () => {
    const cwd = makeTmpDir();
    expect(resolveGenerateOutDir('.plumbus/generated/ui', cwd)).toBe('.plumbus/generated/ui');
    expect(resolveGenerateOutDir('custom-ui', cwd)).toBe('custom-ui');
  });

  it('prefers --out-dir over a detected frontend/', () => {
    const cwd = makeTmpDir();
    fs.mkdirSync(path.join(cwd, 'frontend'));
    expect(resolveGenerateOutDir('other', cwd)).toBe('other');
  });

  it('detects an existing frontend/ directory', () => {
    const cwd = makeTmpDir();
    fs.mkdirSync(path.join(cwd, 'frontend'));
    expect(resolveGenerateOutDir(undefined, cwd)).toBe('frontend');
  });

  it('detects web/ with tsconfig.json when frontend/ is absent', () => {
    const cwd = makeTmpDir();
    fs.mkdirSync(path.join(cwd, 'web'), { recursive: true });
    fs.writeFileSync(path.join(cwd, 'web', 'tsconfig.json'), '{}');
    expect(resolveGenerateOutDir(undefined, cwd)).toBe('web');
  });

  it('detects a Plumbus monorepo frontend package', () => {
    const cwd = makeTmpDir();
    fs.writeFileSync(path.join(cwd, 'pnpm-workspace.yaml'), 'packages:\n  - "backend"\n');
    fs.mkdirSync(path.join(cwd, 'backend'), { recursive: true });
    fs.writeFileSync(path.join(cwd, 'backend', 'package.json'), '{}');
    expect(resolveGenerateOutDir(undefined, cwd)).toBe('frontend');
  });

  it('refuses a last-resort write to .plumbus/generated/ui', () => {
    const cwd = makeTmpDir();
    fs.mkdirSync(path.join(cwd, '.plumbus', 'generated', 'ui'), { recursive: true });
    expect(() => resolveGenerateOutDir(undefined, cwd)).toThrow(
      /--out-dir is required.*\.plumbus\/generated\/ui/,
    );
  });

  it('treats a blank --out-dir as missing', () => {
    expect(() => resolveGenerateOutDir('  ', makeTmpDir())).toThrow(/--out-dir is required/);
  });
});

describe('enforceLocaleParity', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('exits when translations are incomplete', () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    enforceLocaleParity(incompleteTranslations);
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('warns and continues when skipLocaleParity is true', () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    enforceLocaleParity(incompleteTranslations, true);
    expect(exitSpy).not.toHaveBeenCalled();
    expect(logSpy.mock.calls.some((c) => String(c[0]).includes('Skipping locale parity'))).toBe(
      true,
    );
  });

  it('is a no-op when catalogs are complete', () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    enforceLocaleParity([
      {
        name: 'common',
        defaultLocale: 'en',
        locales: ['en', 'he'],
        messages: { en: { save: 'Save' }, he: { save: 'שמור' } },
      },
    ]);
    expect(exitSpy).not.toHaveBeenCalled();
  });
});
