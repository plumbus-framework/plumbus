import type { CapabilityContract } from '@plumbus/core';
import { capabilityClientFnName, generateClientModule } from '@plumbus/ui';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { generateBrowserExtensionScaffold } from '../scaffold.js';

const STUB_TYPES = `declare module 'wxt' {
  export function defineConfig(config: {
    modules: string[];
    manifest: (env: { manifestVersion: number }) => unknown;
  }): unknown;
}

declare module 'wxt/utils/define-background' {
  export function defineBackground(fn: () => void): unknown;
}

declare module 'wxt/utils/define-content-script' {
  export function defineContentScript(cfg: {
    matches: string[];
    registration?: 'manifest' | 'runtime';
    main: () => void;
  }): unknown;
}

declare namespace React {
  interface FormEvent<T = Element> {
    preventDefault(): void;
  }
  interface ChangeEvent<T = Element> {
    target: T;
  }
}

declare module 'react' {
  export function useState<T>(initial: T): [T, (value: T) => void];
  export function useEffect(effect: () => void, deps?: unknown[]): void;
}

declare module 'react/jsx-runtime' {
  export const jsx: (type: unknown, props: unknown, key?: unknown) => unknown;
  export const jsxs: (type: unknown, props: unknown, key?: unknown) => unknown;
  export const Fragment: unknown;
}

declare module 'react-dom/client' {
  export function createRoot(container: Element): { render(children: unknown): void };
}

declare namespace JSX {
  interface IntrinsicElements {
    [elemName: string]: Record<string, unknown>;
  }
}

declare const browser: {
  runtime: {
    sendMessage: (message: unknown) => Promise<unknown>;
    onMessage: {
      addListener: (
        listener: (
          message: unknown,
          sender: unknown,
          sendResponse: (response: unknown) => void,
        ) => boolean | void,
      ) => void;
    };
  };
  storage: {
    local: {
      get: (keys: string | string[]) => Promise<Record<string, unknown>>;
      set: (items: Record<string, unknown>) => Promise<void>;
      remove: (keys: string | string[]) => Promise<void>;
    };
  };
};
`;

function makeCap(): CapabilityContract {
  return {
    name: 'listItems',
    kind: 'query',
    domain: 'items',
    input: z.object({}),
    output: z.object({ items: z.array(z.string()) }),
    effects: { data: [], events: [], external: [], ai: false },
    handler: async () => ({ items: [] }),
  } as CapabilityContract;
}

function writeTree(root: string, files: Array<{ path: string; content: string }>): void {
  for (const file of files) {
    const full = join(root, file.path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, file.content, 'utf8');
  }
}

function runTsc(dir: string): string {
  const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '../../..');
  const tscBin = join(packageRoot, '../../node_modules/typescript/bin/tsc');
  try {
    execFileSync(process.execPath, [tscBin, '-p', dir], {
      cwd: dir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return '';
  } catch (err) {
    const e = err as { stderr?: string; stdout?: string };
    return [e.stdout, e.stderr].filter(Boolean).join('\n') || String(err);
  }
}

describe('generated scaffold compiles', { timeout: 30_000 }, () => {
  it('type-checks the cached bearer client in an app without DOM types', () => {
    const dir = mkdtempSync(join(tmpdir(), 'plumbus-ext-cache-'));
    const capabilities = [makeCap()];
    const flows = [{ name: 'sync', domain: 'items' }];
    const apiBaseUrl = 'https://api.example.com';
    const shell = generateBrowserExtensionScaffold({
      config: { appName: 'CacheTest', apiBaseUrl, registryEntries: [] },
      capabilities,
      flows,
    });
    try {
      writeTree(dir, [
        ...shell.filter((file) => file.path === 'src/client/auth.ts'),
        {
          path: 'src/client/api.ts',
          content: generateClientModule(capabilities, flows, {
            baseUrl: apiBaseUrl,
            authModuleImport: './auth.js',
          }),
        },
        {
          path: 'tsconfig.json',
          content: JSON.stringify({
            compilerOptions: {
              target: 'ES2022',
              module: 'Node16',
              lib: ['ES2022'],
              types: ['node'],
              typeRoots: [resolve('node_modules/@types')],
              strict: true,
              noEmit: true,
              skipLibCheck: true,
            },
          }),
        },
      ]);
      expect(runTsc(dir)).toBe('');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    { appName: 'CompileTest', module: 'NodeNext', moduleResolution: 'NodeNext' },
    { appName: 'Acme {Beta}', module: 'ESNext', moduleResolution: 'Bundler' },
  ])('type-checks $appName under $moduleResolution with the emitted client and shell', ({
    appName,
    module,
    moduleResolution,
  }) => {
    const cap = makeCap();
    const exportName = capabilityClientFnName(cap);
    const registryEntries = [{ messageKey: exportName, exportName }];
    const clientCode = generateClientModule([cap], [], {
      baseUrl: 'https://api.example.com',
      authModuleImport: './auth.js',
    });

    const shellFiles = generateBrowserExtensionScaffold({
      config: {
        appName,
        apiBaseUrl: 'https://api.example.com',
        registryEntries,
        sampleMessageKey: exportName,
      },
      capabilities: [cap],
      flows: [],
    });

    const dir = mkdtempSync(join(tmpdir(), 'plumbus-ext-compile-'));
    try {
      writeTree(dir, [
        ...shellFiles,
        { path: 'src/client/api.ts', content: clientCode },
        { path: 'types/stubs.d.ts', content: STUB_TYPES },
        {
          path: 'src/consumer.ts',
          content: `import { invoke } from './invoke.js';
export async function save(): Promise<null> {
  const result = await invoke<void>('saveItem', {});
  if (!result.ok) throw result.error;
  return result.data;
}`,
        },
        {
          // Simulate wxt prepare. Keep the scaffold's tsconfig and all local modules intact.
          path: '.wxt/tsconfig.json',
          content: JSON.stringify({
            compilerOptions: {
              target: 'ES2022',
              module,
              moduleResolution,
              noEmit: true,
              skipLibCheck: true,
              types: [],
            },
            include: [
              '../entrypoints/**/*',
              '../src/**/*.ts',
              '../types/**/*.d.ts',
              '../wxt.config.ts',
            ],
          }),
        },
      ]);
      expect(runTsc(dir), 'generated scaffold should type-check').toBe('');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
