// ── TypeScript / tsx ESM Loader ──
// - Skips tsx entirely for compiled (`javascriptOnly`) and plain `.js`-only apps.
// - For ESM apps (`"type": "module"`), registers `tsx/esm/api` upfront once per process
//   (or per distinct `tsconfig.json`) whenever TypeScript source files exist in the app,
//   so Node 22/24/26 never split module identity or cache pre-tsx resolution failures.
// - For non-ESM apps (typeless `package.json` or `"type": "commonjs"`), tries Node's native
//   ESM loader first (which natively strips types and supports ESM imports of `@plumbus/core`
//   on Node 22.18+/24+/26+) and falls back to `tsImport` only when native import cannot
//   load the module (e.g. Node 22.12 or `.js`-to-`.ts` specifiers).

import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as JSONC from 'jsonc-parser';

const TSX_FALLBACK_ERROR_CODES = new Set([
  'ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING',
  'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX',
  'ERR_INVALID_TYPESCRIPT_SYNTAX',
  'ERR_MODULE_NOT_FOUND',
  'ERR_INVALID_MODULE_SPECIFIER',
  'ERR_UNSUPPORTED_DIR_IMPORT',
  'ERR_UNKNOWN_FILE_EXTENSION',
  'ERR_IMPORT_ATTRIBUTE_MISSING',
  'ERR_IMPORT_ATTRIBUTE_TYPE_INCOMPATIBLE',
]);

const SKIP_SCAN_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  '.next',
  'build',
  'coverage',
  '.turbo',
]);

const MAX_TS_SCAN_ENTRIES = 2000;
const MAX_TS_SCAN_DEPTH = 6;

interface TsxRegistrationState {
  tsconfigPath: string | undefined;
  unregister: () => void | Promise<void>;
}

let activeTsx: TsxRegistrationState | null = null;
let pendingTsx: {
  tsconfigPath: string | undefined;
  promise: Promise<boolean>;
} | null = null;

/** True when the current Node.js runtime supports native TypeScript type-stripping. */
export function hasNativeTypeStripping(): boolean {
  const features = process.features as { typescript?: string | boolean } | undefined;
  return Boolean(features?.typescript);
}

/**
 * True when the nearest ancestor `package.json` for `targetPath` declares `"type": "module"`.
 * Apps without `"type": "module"` must not activate `tsx.register()` globally because
 * `tsx/esm/api` routes typeless `.ts` files to Node's CJS loader, which fails with
 * `ERR_REQUIRE_CYCLE_MODULE` on Node 22/24 or `ERR_PACKAGE_PATH_NOT_EXPORTED` on ESM-only
 * packages like `@plumbus/core`.
 */
export function isNearestPackageEsm(targetPath: string): boolean {
  let dir: string;
  try {
    const resolved = path.resolve(targetPath);
    dir =
      fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()
        ? resolved
        : path.dirname(resolved);
  } catch {
    dir = path.dirname(path.resolve(targetPath));
  }

  while (true) {
    const pkgPath = path.join(dir, 'package.json');
    if (fs.existsSync(pkgPath)) {
      try {
        const raw = fs.readFileSync(pkgPath, 'utf-8');
        const pkg = JSON.parse(raw) as { type?: unknown };
        return pkg.type === 'module';
      } catch {
        return false;
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

function isNonTestTypeScriptFile(name: string): boolean {
  if (name.endsWith('.d.ts') || name.endsWith('.d.mts') || name.endsWith('.d.cts')) return false;
  if (name.endsWith('.test.ts') || name.endsWith('.spec.ts')) return false;
  return (
    name.endsWith('.ts') || name.endsWith('.mts') || name.endsWith('.cts') || name.endsWith('.tsx')
  );
}

/**
 * True when `rootDir` contains any non-declaration, non-test TypeScript source file
 * (ignoring `node_modules`, `.git`, `dist`, and build output directories).
 */
export function hasTypeScriptSourceFiles(rootDir: string): boolean {
  const start = path.resolve(rootDir);
  if (!fs.existsSync(start)) return false;

  let visited = 0;
  const stack: Array<{ dir: string; depth: number }> = [{ dir: start, depth: 0 }];
  while (stack.length > 0 && visited < MAX_TS_SCAN_ENTRIES) {
    const current = stack.pop();
    if (!current) break;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      visited++;
      if (visited > MAX_TS_SCAN_ENTRIES) return false;
      if (entry.isDirectory()) {
        if (current.depth < MAX_TS_SCAN_DEPTH && !SKIP_SCAN_DIRS.has(entry.name)) {
          stack.push({ dir: path.join(current.dir, entry.name), depth: current.depth + 1 });
        }
      } else if (entry.isFile() && isNonTestTypeScriptFile(entry.name)) {
        return true;
      }
    }
  }
  return false;
}

/** Locate the tsconfig.json that applies to `appRoot`, honoring `TSX_TSCONFIG_PATH`. */
export function findTsconfigPath(appRoot: string = process.cwd()): string | undefined {
  const envTsconfig = process.env.TSX_TSCONFIG_PATH?.trim();
  if (envTsconfig) {
    const resolved = path.resolve(envTsconfig);
    if (fs.existsSync(resolved)) return resolved;
  }
  const candidate = path.join(path.resolve(appRoot), 'tsconfig.json');
  return fs.existsSync(candidate) ? candidate : undefined;
}

function tsconfigFileHasPaths(tsconfigPath: string, depth = 0): boolean {
  if (depth > 5) return false;
  let raw: string;
  try {
    raw = fs.readFileSync(tsconfigPath, 'utf-8');
  } catch {
    return false;
  }
  const parsed = JSONC.parse(raw) as
    | { compilerOptions?: { paths?: Record<string, unknown> }; extends?: string | string[] }
    | undefined;
  if (!parsed || typeof parsed !== 'object') return false;
  const paths = parsed.compilerOptions?.paths;
  if (paths && typeof paths === 'object' && Object.keys(paths).length > 0) {
    return true;
  }
  const extendsList = Array.isArray(parsed.extends)
    ? parsed.extends
    : typeof parsed.extends === 'string'
      ? [parsed.extends]
      : [];
  const dir = path.dirname(tsconfigPath);
  for (const ext of extendsList) {
    if (!ext.startsWith('.')) continue;
    const resolved = path.resolve(dir, ext);
    const target = fs.existsSync(resolved)
      ? resolved
      : fs.existsSync(`${resolved}.json`)
        ? `${resolved}.json`
        : undefined;
    if (target && tsconfigFileHasPaths(target, depth + 1)) {
      return true;
    }
  }
  return false;
}

/** True when `appRoot`'s tsconfig.json (or a relative `extends` base) defines `compilerOptions.paths`. */
export function hasTsconfigPaths(appRoot: string = process.cwd()): boolean {
  const tsconfigPath = findTsconfigPath(appRoot);
  return tsconfigPath !== undefined && tsconfigFileHasPaths(tsconfigPath);
}

/**
 * True when an ESM `import()` error may be recoverable by falling back to `tsx`
 * (non-erasable TS syntax, extensionless/.js-to-.ts relative imports, path aliases,
 * or TypeScript inside node_modules). Normal runtime errors return false so we never
 * re-execute module side effects unnecessarily.
 */
export function shouldFallbackToTsx(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && TSX_FALLBACK_ERROR_CODES.has(code);
}

function isTsxActiveForTsconfig(tsconfigPath: string | undefined): boolean {
  if (!activeTsx) return false;
  return tsconfigPath === undefined || activeTsx.tsconfigPath === tsconfigPath;
}

/** True when `tsx` has been registered in this process (optionally for a specific appRoot). */
export function isTsxRegistered(appRoot?: string): boolean {
  if (!activeTsx) return false;
  if (appRoot === undefined) return true;
  return isTsxActiveForTsconfig(findTsconfigPath(appRoot));
}

/**
 * Ensure `tsx/esm/api` is registered for `appRoot`.
 * Idempotent across `loadAppConfig`, `discoverResources`, and `loadServerExtensions`:
 * `tsx.register()` is called at most once for a given `tsconfig.json` (and concurrent
 * callers share the same in-flight promise).
 */
export async function ensureTsxRegistered(appRoot: string = process.cwd()): Promise<boolean> {
  const tsconfigPath = findTsconfigPath(appRoot);
  if (isTsxActiveForTsconfig(tsconfigPath)) {
    return true;
  }
  if (pendingTsx && pendingTsx.tsconfigPath === tsconfigPath) {
    return pendingTsx.promise;
  }

  const pending: { tsconfigPath: string | undefined; promise: Promise<boolean> } = {
    tsconfigPath,
    promise: Promise.resolve(false),
  };
  pending.promise = (async (): Promise<boolean> => {
    try {
      if (activeTsx) {
        await activeTsx.unregister();
        activeTsx = null;
      }
      // Import tsx/esm/api directly through ESM package exports (never createRequire().resolve,
      // which resolves the CJS entry and fails on Node 22.12–22.22.2 and 24.0–24.11.0).
      const tsx = (await import('tsx/esm/api')) as {
        register: (opts?: { tsconfig?: string }) => () => void | Promise<void>;
      };
      const unregister = tsx.register(tsconfigPath ? { tsconfig: tsconfigPath } : undefined);
      activeTsx = { tsconfigPath, unregister };
      return true;
    } catch {
      // tsx not available; only natively supported modules can be imported
      return false;
    } finally {
      if (pendingTsx === pending) {
        pendingTsx = null;
      }
    }
  })();

  pendingTsx = pending;
  return pending.promise;
}

function normalizeImportedModule(mod: Record<string, unknown>): Record<string, unknown> {
  const def = mod.default;
  if (
    typeof def === 'object' &&
    def !== null &&
    (def as { __esModule?: unknown }).__esModule === true
  ) {
    return def as Record<string, unknown>;
  }
  return mod;
}

async function importWithTsImport(
  fileUrl: string,
  appRoot: string,
): Promise<Record<string, unknown>> {
  const tsconfig = findTsconfigPath(appRoot);
  const tsx = (await import('tsx/esm/api')) as {
    tsImport: (
      specifier: string,
      options: { parentURL: string; tsconfig?: string },
    ) => Promise<Record<string, unknown>>;
  };
  const mod = await tsx.tsImport(fileUrl, {
    parentURL: import.meta.url,
    ...(tsconfig ? { tsconfig } : {}),
  });
  return normalizeImportedModule(mod);
}

/**
 * Upfront loader preparation for a batch of discovered files.
 * - Never registers `tsx` for plain `.js`-only apps (no TypeScript source files).
 * - For ESM apps (`"type": "module"`), registers `tsx` once upfront before the first
 *   import (including mixed `.js` → `.ts` apps) so Node's ESM module cache never splits
 *   module identity or caches pre-tsx resolution failures.
 * - For non-ESM apps (no `"type": "module"`), ensures `tsx.register()` is not active so
 *   Node's native loader handles `.ts` modules as ESM on Node 22.18+/24+/26+.
 */
export async function prepareTsLoader(
  appRoot: string,
  hasTypeScriptFiles: boolean,
): Promise<boolean> {
  if (!isNearestPackageEsm(appRoot)) {
    if (activeTsx) {
      await resetTsxLoader();
    }
    return false;
  }
  if (!hasTypeScriptFiles && !hasTypeScriptSourceFiles(appRoot)) {
    return false;
  }
  return ensureTsxRegistered(appRoot);
}

export interface ImportModuleOptions {
  /** Never load or register `tsx` (used by compiled JavaScript-only workers). */
  javascriptOnly?: boolean;
  /** Caller already ran `prepareTsLoader(appRoot, ...)` for this batch. */
  prechecked?: boolean;
}

/**
 * Dynamically import an ESM `.js` or `.ts` module.
 * - Compiled (`javascriptOnly`) imports always use Node's native loader without `tsx`.
 * - ESM (`"type": "module"`) apps register `tsx` upfront once per tsconfig whenever the
 *   target is TypeScript or the project contains TypeScript source files (so plain `.js`
 *   apps skip `tsx`, while mixed `.js` → `.ts` apps load cleanly with single module identity).
 * - Non-ESM (typeless or `"type": "commonjs"`) apps try native `import()` first and fall
 *   back to `tsImport` only when native import cannot resolve/parse the module.
 */
export async function importModuleWithTsxFallback(
  filePath: string,
  appRoot: string = process.cwd(),
  options: ImportModuleOptions = {},
): Promise<Record<string, unknown>> {
  const fileUrl = pathToFileURL(filePath).href;
  if (options.javascriptOnly) {
    return (await import(fileUrl)) as Record<string, unknown>;
  }

  const isEsm = isNearestPackageEsm(filePath);
  const isTypeScript =
    filePath.endsWith('.ts') || filePath.endsWith('.mts') || filePath.endsWith('.cts');

  if (isEsm) {
    if (
      !options.prechecked &&
      (isTypeScript ||
        hasTypeScriptSourceFiles(appRoot) ||
        hasTypeScriptSourceFiles(path.dirname(filePath)))
    ) {
      await ensureTsxRegistered(appRoot);
    }
    return (await import(fileUrl)) as Record<string, unknown>;
  }

  // Non-ESM package (no `"type": "module"`): avoid global `tsx.register()` so Node's native
  // loader treats ESM-syntax `.ts` files as ESM (avoiding ERR_REQUIRE_CYCLE_MODULE on Node 22/24).
  if (activeTsx) {
    await resetTsxLoader();
  }

  try {
    return (await import(fileUrl)) as Record<string, unknown>;
  } catch (err) {
    if (shouldFallbackToTsx(err)) {
      return await importWithTsImport(fileUrl, appRoot);
    }
    throw err;
  }
}

/** Unregister any active `tsx` hook. Intended for test isolation. */
export async function resetTsxLoader(): Promise<void> {
  if (pendingTsx) {
    await pendingTsx.promise;
  }
  if (activeTsx) {
    const prev = activeTsx;
    activeTsx = null;
    await prev.unregister();
  }
}
