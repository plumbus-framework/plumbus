// ── TypeScript / tsx ESM Loader ──
// - Skips tsx entirely for compiled (`javascriptOnly`) imports.
// - Registers `tsx/esm/api` before the first app file is imported, once for everything that loads
//   at the same time, so Node 22/24/26 never cache pre-tsx resolution failures.
// - Unregisters it when loading is done: an `import()` in a handler is resolved by Node itself.
// - Callers with only JavaScript files to load skip it (`discoverResources`,
//   `loadServerExtensions`), so compiled deployments do not pay for tsx.
// - Where 0.9.0-beta.35 never got tsx registered (see `usesNodeLoaderOnly`), Node loads app files.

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

interface TsxLoaderState {
  active: { unregister: () => void | Promise<void> } | null;
  pending: Promise<boolean> | null;
  /** Loads in progress; tsx is unregistered when the last one ends. */
  users: number;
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

/** First Node releases, per major, on which 0.9.0-beta.35 got tsx registered. */
const TSX_REGISTERED_SINCE = [
  [22, 22, 3],
  [24, 11, 1],
  [25, 1, 0],
] as const;

/** True on Node before 22.22.3, 24.0–24.11.0 and 25.0, where 0.9.0-beta.35 never got tsx registered. */
export function isNodeWithoutReleasedTsx(version: string = process.versions.node): boolean {
  const [major = 0, minor = 0, patch = 0] = version
    .split('.')
    .map((part) => Number.parseInt(part, 10));
  const since = TSX_REGISTERED_SINCE.find(([sinceMajor]) => sinceMajor === major);
  if (!since) return false;
  return minor < since[1] || (minor === since[1] && patch < since[2]);
}

/**
 * True when Node itself must load `files` of the app, without tsx.
 *
 * On older Node releases (see {@link isNodeWithoutReleasedTsx}) tsx runs through asynchronous
 * hooks. Releases up to 0.9.0-beta.35 failed to register it there, silently, so Node loaded the app.
 * Registering it breaks files that work without it: tsx loads a file whose package has no
 * `"type": "module"` as CommonJS, and its `import '@plumbus/core'` fails with
 * ERR_REQUIRE_CYCLE_MODULE. The exception is TypeScript in an ESM app on a Node that cannot load
 * TypeScript itself: nothing loaded there before, so tsx can only help.
 */
export function usesNodeLoaderOnly(appRoot: string, files: readonly string[]): boolean {
  if (!isNodeWithoutReleasedTsx()) return false;
  if (hasNativeTypeStripping() || !isNearestPackageEsm(appRoot)) return true;
  return !files.some((file) => file.endsWith('.ts'));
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
  const tsconfigPath = path.join(path.resolve(appRoot), 'tsconfig.json');
  return fs.existsSync(tsconfigPath) && tsconfigFileHasPaths(tsconfigPath);
}

/**
 * True when an ESM `import()` error may be recoverable by a TypeScript loader.
 */
export function shouldFallbackToTsx(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && TSX_FALLBACK_ERROR_CODES.has(code);
}

/** True while `tsx` is registered in this process. */
export function isTsxRegistered(): boolean {
  return loader.active !== null;
}

/**
 * Register `tsx/esm/api`, unless a load in progress has already. There is never more than one
 * registration, whichever apps are loading, so none can be left behind. As in 0.9.0-beta.35, tsx picks
 * the tsconfig itself: `TSX_TSCONFIG_PATH`, or the one that applies to the working directory.
 */
function ensureTsxRegistered(): Promise<boolean> {
  if (loader.active) return Promise.resolve(true);
  loader.pending ??= (async (): Promise<boolean> => {
    try {
      // Import through ESM package exports: createRequire().resolve picks the CJS entry.
      const tsx = (await import('tsx/esm/api')) as {
        register: () => () => void | Promise<void>;
      };
      loader.active = { unregister: tsx.register() };
      return true;
    } catch {
      // tsx not available; only natively supported modules can be imported
      return false;
    } finally {
      loader.pending = null;
    }
  })();
  return loader.pending;
}

/**
 * Prepare the loader for a batch of discovered files: registers `tsx/esm/api` once before the
 * first import (including mixed `.js` → `.ts` apps), so Node's ESM module cache never splits
 * module identity or caches pre-tsx resolution failures. Call {@link releaseTsLoader} afterwards.
 * Returns false when Node loads `files` itself.
 */
export async function prepareTsLoader(appRoot: string, files: readonly string[]): Promise<boolean> {
  loader.users += 1;
  if (!loader.active) await preloadModules?.();
  if (usesNodeLoaderOnly(appRoot, files)) return false;
  return ensureTsxRegistered();
}

/**
 * End a batch started with {@link prepareTsLoader}: tsx is unregistered once nothing else is
 * loading, as in 0.9.0-beta.35. While registered it also rewrites what the running app imports later, e.g.
 * a `tsconfig` path that points a package at its declarations makes `import()` in a handler load
 * the `.d.ts` file. It would also get in the way of a package that registers its own tsx.
 */
export async function releaseTsLoader(): Promise<void> {
  loader.users = Math.max(0, loader.users - 1);
  if (loader.users === 0) await resetTsxLoader();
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
 * - Everything else goes through `tsx`, registered while files are loading, also when the app
 *   contains only JavaScript: such code may rely on it for extensionless and directory
 *   imports, `tsconfig` path aliases, and JSON imports without an attribute. The exception is
 *   {@link usesNodeLoaderOnly}.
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
  return importWithTsx(fileUrl, !usesNodeLoaderOnly(appRoot, [filePath]));
}

/** Import one file, with tsx registered while it loads unless `useTsx` is false. */
async function importWithTsx(fileUrl: string, useTsx = true): Promise<Record<string, unknown>> {
  loader.users += 1;
  try {
    if (useTsx) await ensureTsxRegistered();
    return (await import(fileUrl)) as Record<string, unknown>;
  } finally {
    await releaseTsLoader();
  }
}

/**
 * A `SyntaxError` from parsing a module. One that running code threw (`JSON.parse`, `new RegExp`)
 * has that code on top of its stack, not the module loader.
 */
function isModuleParseError(error: unknown): boolean {
  if (!(error instanceof SyntaxError)) return false;
  const top = error.stack?.split('\n').find((line) => /^\s+at /.test(line));
  return top === undefined || /node:internal\/|[\\/](?:tsx|esbuild)[\\/]/.test(top);
}

/** The file (or one it imports) could not be resolved or parsed; its own code did not throw. */
function isLoadFailure(error: unknown): boolean {
  return (
    isModuleParseError(error) ||
    shouldFallbackToTsx(error) ||
    // tsx reads the file as CommonJS: a bare import it cannot resolve, or ESM on older Node releases.
    ['MODULE_NOT_FOUND', 'ERR_REQUIRE_CYCLE_MODULE'].includes(
      String((error as { code?: unknown } | null)?.code),
    )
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
  if (options.javascriptOnly) return importModuleWithTsxFallback(filePath, appRoot, options);
  try {
    // tsx on every Node release: unlike the other app files, the config always got it.
    return await importWithTsx(pathToFileURL(filePath).href);
  } catch (error) {
    if (isNearestPackageEsm(filePath) || !isLoadFailure(error)) {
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
    await loader.pending;
  }
  if (loader.active) {
    const prev = loader.active;
    loader.active = null;
    await prev.unregister();
  }
}
