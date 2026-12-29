// ── Lazy TypeScript / tsx ESM Loader ──
// Uses Node's native ESM (and built-in type-stripping on Node 22.18+/24+/26+) by default,
// and registers tsx/esm/api at most once per process (or per distinct tsconfig.json) only when
// required by older Node versions, tsconfig compilerOptions.paths, or non-erasable TS /
// extensionless / .js-to-.ts imports.

import * as JSONC from 'jsonc-parser';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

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
let pendingTsx: {
  tsconfigPath: string | undefined;
  promise: Promise<boolean>;
} | null = null;

/** True when the current Node.js runtime supports native TypeScript type-stripping. */
export function hasNativeTypeStripping(): boolean {
  const features = process.features as { typescript?: string | boolean } | undefined;
  return Boolean(features?.typescript);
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
 * True when an ESM `import()` error may be recoverable by registering `tsx`
 * (non-erasable TS syntax, extensionless/.js-to-.ts relative imports, path aliases,
 * or TypeScript inside node_modules). Normal runtime errors return false so we never
 * re-execute module side effects unnecessarily.
 */
export function shouldFallbackToTsx(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error instanceof SyntaxError) return true;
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
      const req = createRequire(import.meta.url);
      const tsxPath = req.resolve('tsx/esm/api');
      const tsx = (await import(pathToFileURL(tsxPath).href)) as {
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
 * Upfront loader preparation for a batch of discovered files.
 * - Never registers `tsx` when no `.ts` files are being imported.
 * - On Node 22.18+/24+/26+ with native type-stripping, skips upfront `tsx` registration
 *   unless `tsconfig.json` configures `compilerOptions.paths`.
 * - On older Node (22.12–22.17) without native type-stripping, registers `tsx` upfront
 *   when `.ts` files are present.
 */
export async function prepareTsLoader(
  appRoot: string,
  hasTypeScriptFiles: boolean,
): Promise<boolean> {
  if (!hasTypeScriptFiles) {
    return false;
  }
  if (!hasNativeTypeStripping() || hasTsconfigPaths(appRoot)) {
    return ensureTsxRegistered(appRoot);
  }
  return false;
}

export interface ImportModuleOptions {
  /** Never load or register `tsx` (used by compiled JavaScript-only workers). */
  javascriptOnly?: boolean;
  /** Caller already ran `prepareTsLoader(appRoot, ...)` for this batch. */
  prechecked?: boolean;
}

/**
 * Dynamically import an ESM `.js` or `.ts` module using Node's native loader first,
 * lazily registering `tsx` and retrying once only if a recoverable TS/resolution error occurs.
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

  const isTypeScript = filePath.endsWith('.ts') || filePath.endsWith('.mts');
  if (!options.prechecked && isTypeScript) {
    await prepareTsLoader(appRoot, true);
  }

  const tsconfigPath = findTsconfigPath(appRoot);
  const hadTsxBefore = isTsxActiveForTsconfig(tsconfigPath);

  try {
    return (await import(fileUrl)) as Record<string, unknown>;
  } catch (err) {
    if (!hadTsxBefore && shouldFallbackToTsx(err)) {
      const registered = await ensureTsxRegistered(appRoot);
      if (registered) {
        // Append a query param so Node 22/24's ESM module cache does not
        // replay the pre-tsx failed ModuleJob for the same URL.
        return (await import(`${fileUrl}?plumbus_tsx_retry=1`)) as Record<string, unknown>;
      }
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
