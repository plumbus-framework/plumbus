// ── TypeScript / tsx ESM Loader ──
// - Skips tsx entirely for compiled (`javascriptOnly`) imports.
// - Registers `tsx/esm/api` upfront once per process (or per distinct `tsconfig.json`), so
//   Node 22/24/26 never split module identity or cache pre-tsx resolution failures.
// - Callers with only JavaScript files to load skip it (`discoverResources`,
//   `loadServerExtensions`), so compiled deployments do not pay for tsx.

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

interface TsxLoaderState {
  active: TsxRegistrationState | null;
  pending: { tsconfigPath: string | undefined; promise: Promise<boolean> } | null;
  /** Imports in progress that need tsx only while they run. */
  users: number;
  /** TypeScript files of an app with `"type": "module"` were loaded: tsx stays registered. */
  kept?: boolean;
}

/**
 * One tsx registration per process, shared with `@plumbus/voice` (same symbol and shape there).
 * Two active registrations break TypeScript files in apps without `"type": "module"`.
 */
const shared = globalThis as { [key: symbol]: TsxLoaderState | undefined };
const loaderKey = Symbol.for('@plumbus/tsx-loader');
const loader: TsxLoaderState = shared[loaderKey] ?? { active: null, pending: null, users: 0 };
shared[loaderKey] = loader;

let preloadModules: (() => Promise<unknown>) | undefined;

/**
 * Load modules right before the first app files are, while no hook is active: app files import
 * `@plumbus/core`, whose several hundred modules would otherwise pass through the hook one by
 * one. Set by the CLI; the voice worker stays small and does not load all of core.
 */
export function preloadBeforeAppFiles(load: () => Promise<unknown>): void {
  preloadModules = load;
}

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
  if (!loader.active) return false;
  return tsconfigPath === undefined || loader.active.tsconfigPath === tsconfigPath;
}

/** True when `tsx` has been registered in this process (optionally for a specific appRoot). */
export function isTsxRegistered(appRoot?: string): boolean {
  if (!loader.active) return false;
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
  if (loader.pending && loader.pending.tsconfigPath === tsconfigPath) {
    return loader.pending.promise;
  }

  const pending: { tsconfigPath: string | undefined; promise: Promise<boolean> } = {
    tsconfigPath,
    promise: Promise.resolve(false),
  };
  pending.promise = (async (): Promise<boolean> => {
    try {
      if (loader.active) {
        await loader.active.unregister();
        loader.active = null;
      }
      // Import tsx/esm/api directly through ESM package exports (never createRequire().resolve,
      // which resolves the CJS entry and fails on Node 22.12–22.22.2 and 24.0–24.11.0).
      const tsx = (await import('tsx/esm/api')) as {
        register: (opts?: { tsconfig?: string }) => () => void | Promise<void>;
      };
      const unregister = tsx.register(tsconfigPath ? { tsconfig: tsconfigPath } : undefined);
      loader.active = { tsconfigPath, unregister };
      return true;
    } catch {
      // tsx not available; only natively supported modules can be imported
      return false;
    } finally {
      if (loader.pending === pending) {
        loader.pending = null;
      }
    }
  })();

  loader.pending = pending;
  return pending.promise;
}

/** End an import that needed tsx only while it ran. `force` also ends a kept registration. */
async function endTransientUse(force: boolean): Promise<void> {
  loader.users = Math.max(0, loader.users - 1);
  if (loader.users === 0 && (force || !loader.kept)) await resetTsxLoader();
}

/**
 * Prepare the loader for a batch of discovered files: registers `tsx/esm/api` once before the
 * first import (including mixed `.js` → `.ts` apps), so Node's ESM module cache never splits
 * module identity or caches pre-tsx resolution failures. Call {@link releaseTsLoader} afterwards.
 */
export async function prepareTsLoader(appRoot: string): Promise<boolean> {
  if (isNearestPackageEsm(appRoot)) loader.kept = true;
  else loader.users += 1;
  if (!loader.active) await preloadModules?.();
  return ensureTsxRegistered(appRoot);
}

/**
 * End a batch started with {@link prepareTsLoader}. An app without `"type": "module"` gets tsx
 * unregistered again once nothing else is loading, so another package that registers its own
 * (as releases before core 0.8.13 do) can still load the app's files.
 */
export async function releaseTsLoader(appRoot: string): Promise<void> {
  if (!isNearestPackageEsm(appRoot)) await endTransientUse(true);
}

export interface ImportModuleOptions {
  /** Never load or register `tsx` (compiled JavaScript, voice workers). */
  javascriptOnly?: boolean;
  /** Caller already ran `prepareTsLoader(appRoot, ...)` for this batch. */
  prechecked?: boolean;
}

/**
 * Dynamically import a `.js` or `.ts` module.
 * - `javascriptOnly` imports use Node's native loader without registering a TS hook.
 * - Everything else goes through `tsx`, registered once per tsconfig. A JavaScript file gets it
 *   only for its own import (it may have `.ts` siblings), so a compiled app stays without it.
 */
export async function importModuleWithTsxFallback(
  filePath: string,
  appRoot: string = process.cwd(),
  options: ImportModuleOptions = {},
): Promise<Record<string, unknown>> {
  const fileUrl = pathToFileURL(filePath).href;
  if (options.javascriptOnly || options.prechecked) {
    return (await import(fileUrl)) as Record<string, unknown>;
  }
  const typeless = !isNearestPackageEsm(appRoot);
  const transient = typeless || !filePath.endsWith('.ts');
  if (transient) loader.users += 1;
  else loader.kept = true;
  try {
    await ensureTsxRegistered(appRoot);
    return (await import(fileUrl)) as Record<string, unknown>;
  } finally {
    if (transient) await endTransientUse(typeless);
  }
}

/** The file (or one it imports) could not be resolved or parsed; its own code did not throw. */
function isLoadFailure(error: unknown): boolean {
  return (
    error instanceof SyntaxError ||
    shouldFallbackToTsx(error) ||
    (error as { code?: unknown } | null)?.code === 'MODULE_NOT_FOUND'
  );
}

/**
 * Import `config/app.config.*` on the shared ESM loader, so it does not bring a second copy of
 * core, zod and drizzle-orm. In an app without `"type": "module"` that loader does not cover ESM
 * syntax in `.js` files or `tsconfig` path aliases; a config that fails to load there is loaded
 * in an isolated `tsImport()` scope, which does.
 */
export async function importAppConfigModule(
  filePath: string,
  appRoot: string,
  options: Pick<ImportModuleOptions, 'javascriptOnly'> = {},
): Promise<Record<string, unknown>> {
  try {
    return await importModuleWithTsxFallback(filePath, appRoot, options);
  } catch (error) {
    if (options.javascriptOnly || isNearestPackageEsm(filePath) || !isLoadFailure(error)) {
      throw error;
    }
    const { tsImport } = await import('tsx/esm/api');
    return (await tsImport(pathToFileURL(filePath).href, import.meta.url)) as Record<
      string,
      unknown
    >;
  }
}

/** Unregister any active `tsx` hook. Intended for test isolation. */
export async function resetTsxLoader(): Promise<void> {
  if (loader.pending) {
    await loader.pending.promise;
  }
  loader.kept = false;
  if (loader.active) {
    const prev = loader.active;
    loader.active = null;
    await prev.unregister();
  }
}
