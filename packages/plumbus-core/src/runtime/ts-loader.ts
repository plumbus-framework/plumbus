// ── TypeScript / tsx ESM Loader ──
// - Skips tsx entirely for compiled (`javascriptOnly`) imports.
// - Registers `tsx/esm/api` upfront once per process (or per distinct `tsconfig.json`), so
//   Node 22/24/26 never split module identity or cache pre-tsx resolution failures.
// - `config/app.config.*` of an app without `"type": "module"` is loaded with `tsImport()`.
//   Such apps rely on tsx for path aliases, JSON imports, `require` and `__dirname`.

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

interface TsxRegistrationState {
  tsconfigPath: string | undefined;
  unregister: () => void | Promise<void>;
}

let activeTsx: TsxRegistrationState | null = null;
let preloadModules: (() => Promise<unknown>) | undefined;

/**
 * Load modules right before the first app files are, while no hook is active: app files import
 * `@plumbus/core`, whose several hundred modules would otherwise pass through the hook one by
 * one. Set by the CLI; the voice worker stays small and does not load all of core.
 */
export function preloadBeforeAppFiles(load: () => Promise<unknown>): void {
  preloadModules = load;
}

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
 * True when an ESM `import()` error may be recoverable by a TypeScript loader.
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

/**
 * Prepare the loader for a batch of discovered files: registers `tsx/esm/api` once before the
 * first import (including mixed `.js` → `.ts` apps), so Node's ESM module cache never splits
 * module identity or caches pre-tsx resolution failures.
 */
export async function prepareTsLoader(appRoot: string): Promise<boolean> {
  if (!activeTsx) await preloadModules?.();
  return ensureTsxRegistered(appRoot);
}

export interface ImportModuleOptions {
  /** Never load or register `tsx` (used by compiled JavaScript-only workers). */
  javascriptOnly?: boolean;
  /** Caller already ran `prepareTsLoader(appRoot, ...)` for this batch. */
  prechecked?: boolean;
}

/**
 * Dynamically import a `.js` or `.ts` module.
 * - Compiled (`javascriptOnly`) imports always use Node's native loader without any TS hook.
 * - Everything else goes through `tsx`, registered once per tsconfig, also when the app
 *   contains only JavaScript: such code may rely on it for extensionless and directory
 *   imports, `tsconfig` path aliases, and JSON imports without an attribute.
 */
export async function importModuleWithTsxFallback(
  filePath: string,
  appRoot: string = process.cwd(),
  options: ImportModuleOptions = {},
): Promise<Record<string, unknown>> {
  const fileUrl = pathToFileURL(filePath).href;
  if (!options.javascriptOnly && !options.prechecked) await ensureTsxRegistered(appRoot);
  return (await import(fileUrl)) as Record<string, unknown>;
}

/**
 * Import `config/app.config.*`. An app without `"type": "module"` is loaded in an isolated
 * `tsImport()` scope, which accepts ESM syntax there without registering a global hook.
 */
export async function importAppConfigModule(
  filePath: string,
  appRoot: string,
  options: Pick<ImportModuleOptions, 'javascriptOnly'> = {},
): Promise<Record<string, unknown>> {
  if (options.javascriptOnly || isNearestPackageEsm(filePath)) {
    return importModuleWithTsxFallback(filePath, appRoot, options);
  }
  const { tsImport } = await import('tsx/esm/api');
  return (await tsImport(pathToFileURL(filePath).href, import.meta.url)) as Record<string, unknown>;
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
