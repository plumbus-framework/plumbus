// ── TypeScript / tsx ESM Loader ──
// - Skips tsx entirely for compiled (`javascriptOnly`) imports.
// - Registers `tsx/esm/api` upfront once per process (or per distinct `tsconfig.json`), so
//   Node 22/24/26 never split module identity or cache pre-tsx resolution failures.
// - `config/app.config.*` is loaded with `tsImport()`, afresh on every call.
// - Where core 0.8.12 never got tsx registered (see `usesNodeLoaderOnly`), Node loads app files.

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
  /** Imports in progress in apps without `"type": "module"`. */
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

/** First Node releases, per major, on which core 0.8.12 got tsx registered. */
const TSX_REGISTERED_SINCE = [
  [22, 22, 3],
  [24, 11, 1],
  [25, 1, 0],
] as const;

/** True on Node before 22.22.3, 24.0–24.11.0 and 25.0, where core 0.8.12 never got tsx registered. */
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
 * hooks. Releases up to core 0.8.12 failed to register it there, silently, so Node loaded the app.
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

/**
 * Locate the tsconfig.json for the app's files, honoring `TSX_TSCONFIG_PATH`. The one that applies to
 * the working directory comes first, as tsx picks it on its own (and did before core 0.8.13); the
 * one in `appRoot` is used when there is none.
 */
export function findTsconfigPath(appRoot: string = process.cwd()): string | undefined {
  const envTsconfig = process.env.TSX_TSCONFIG_PATH?.trim();
  if (envTsconfig) {
    const resolved = path.resolve(envTsconfig);
    if (fs.existsSync(resolved)) return resolved;
  }
  for (let dir = process.cwd(); ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, 'tsconfig.json');
    if (fs.existsSync(candidate)) return candidate;
    if (path.dirname(dir) === dir) break;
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
      // Import through ESM package exports: createRequire().resolve picks the CJS entry.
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

/**
 * Prepare the loader for a batch of discovered files: registers `tsx/esm/api` once before the
 * first import (including mixed `.js` → `.ts` apps), so Node's ESM module cache never splits
 * module identity or caches pre-tsx resolution failures. Call {@link releaseTsLoader} afterwards.
 * Returns false when Node loads `files` itself.
 */
export async function prepareTsLoader(appRoot: string, files: readonly string[]): Promise<boolean> {
  if (!isNearestPackageEsm(appRoot)) loader.users += 1;
  if (!loader.active) await preloadModules?.();
  if (usesNodeLoaderOnly(appRoot, files)) return false;
  return ensureTsxRegistered(appRoot);
}

/**
 * End a batch started with {@link prepareTsLoader}. An app without `"type": "module"` gets tsx
 * unregistered again once nothing else is loading, so another package that registers its own
 * (as releases before core 0.8.13 do) can still load the app's files.
 */
export async function releaseTsLoader(appRoot: string): Promise<void> {
  if (isNearestPackageEsm(appRoot)) return;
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
 * - Everything else goes through `tsx`, registered once per tsconfig, also when the app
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
  if (!isNearestPackageEsm(appRoot)) loader.users += 1;
  try {
    if (!usesNodeLoaderOnly(appRoot, [filePath])) await ensureTsxRegistered(appRoot);
    return (await import(fileUrl)) as Record<string, unknown>;
  } finally {
    await releaseTsLoader(appRoot);
  }
}

/**
 * Import `config/app.config.*` in an isolated `tsImport()` scope. It accepts ESM syntax and path
 * aliases in every app without registering a global hook, and evaluates the file again on each
 * call, so an app that reloads its configuration sees the changes. Compiled (`javascriptOnly`)
 * workers import the file natively.
 */
export async function importAppConfigModule(
  filePath: string,
  options: Pick<ImportModuleOptions, 'javascriptOnly'> = {},
): Promise<Record<string, unknown>> {
  const fileUrl = pathToFileURL(filePath).href;
  if (options.javascriptOnly) return (await import(fileUrl)) as Record<string, unknown>;
  const { tsImport } = await import('tsx/esm/api');
  return (await tsImport(fileUrl, import.meta.url)) as Record<string, unknown>;
}

/** Unregister any active `tsx` hook. Intended for test isolation. */
export async function resetTsxLoader(): Promise<void> {
  if (loader.pending) {
    await loader.pending.promise;
  }
  if (loader.active) {
    const prev = loader.active;
    loader.active = null;
    await prev.unregister();
  }
}
