// ── TypeScript / tsx ESM Loader ──
// - Skips tsx entirely for compiled (`javascriptOnly`) and plain `.js`-only apps.
// - For ESM apps (`"type": "module"`), registers `tsx/esm/api` upfront once per process
//   (or per distinct `tsconfig.json`) whenever TypeScript source files exist in the app,
//   so Node 22/24/26 never split module identity or cache pre-tsx resolution failures.
// - For non-ESM apps (typeless `package.json` or `"type": "commonjs"`), registers a
//   lightweight ESM-preserving TypeScript loader hook scoped strictly to those app roots
//   (avoiding `tsx.register()`'s CJS routing, which fails with ERR_REQUIRE_CYCLE_MODULE
//   on Node 22/24 and ERR_PACKAGE_PATH_NOT_EXPORTED when importing ESM-only SDK packages
//   like `@plumbus/core` or `@plumbus/voice`).

import * as fs from 'node:fs';
import { createRequire, register as registerEsmHooks } from 'node:module';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { MessageChannel, type MessagePort } from 'node:worker_threads';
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

// Scoped ESM-preserving hook state for typeless / non-ESM app roots.
const typelessRoots = new Set<string>();
let typelessSyncHookInstalled = false;
let typelessAsyncSetup: Promise<MessagePort | null> | null = null;
let cachedEsbuildTransform:
  | ((
      input: string,
      options: { loader: 'ts' | 'tsx'; format: 'esm'; target: string; sourcefile: string },
    ) => { code: string })
  | null = null;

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

function resolveEsbuildPath(): string | null {
  try {
    const req = createRequire(import.meta.url);
    const tsxPkg = req.resolve('tsx/package.json');
    return createRequire(tsxPkg).resolve('esbuild');
  } catch {
    try {
      return createRequire(import.meta.url).resolve('esbuild');
    } catch {
      return null;
    }
  }
}

function resolveRelativeTsTarget(parentUrl: string, specifier: string): string | null {
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) return null;
  const qIdx = specifier.search(/[?#]/);
  const bare = qIdx === -1 ? specifier : specifier.slice(0, qIdx);
  const suffix = qIdx === -1 ? '' : specifier.slice(qIdx);
  const parentDir = path.dirname(fileURLToPath(parentUrl));
  const candidate = path.resolve(parentDir, bare);
  const stat = fs.statSync(candidate, { throwIfNoEntry: false });
  if (stat?.isFile()) return null;

  const tries = bare.endsWith('.js')
    ? [`${candidate.slice(0, -3)}.ts`, `${candidate.slice(0, -3)}.tsx`]
    : bare.endsWith('.mjs')
      ? [`${candidate.slice(0, -4)}.mts`]
      : [
          `${candidate}.ts`,
          `${candidate}.tsx`,
          `${candidate}.js`,
          path.join(candidate, 'index.ts'),
          path.join(candidate, 'index.tsx'),
          path.join(candidate, 'index.js'),
        ];
  for (const target of tries) {
    const targetStat = fs.statSync(target, { throwIfNoEntry: false });
    if (targetStat?.isFile()) {
      return `${pathToFileURL(target).href}${suffix}`;
    }
  }
  return null;
}

function isUnderAnyTypelessRoot(url: string): boolean {
  if (!url.startsWith('file://') || url.includes('/node_modules/')) return false;
  for (const prefix of typelessRoots) {
    if (url.startsWith(prefix)) return true;
  }
  return false;
}

function toRootPrefix(rootDir: string): string {
  const href = pathToFileURL(path.resolve(rootDir)).href;
  return href.endsWith('/') ? href : `${href}/`;
}

async function ensureTypelessEsmHook(appRoot: string): Promise<boolean> {
  const rootPrefix = toRootPrefix(appRoot);
  if (typelessRoots.has(rootPrefix)) return true;

  const esbuildPath = resolveEsbuildPath();
  if (!esbuildPath) return false;

  // Prefer Node's synchronous registerHooks (Node 22.15+, 24+, 26+) to avoid worker-thread
  // overhead and DEP0205 warnings. Fall back to module.register() on Node 22.12–22.14.
  const moduleBuiltin = (await import('node:module')) as {
    registerHooks?: (hooks: {
      resolve?: (
        specifier: string,
        context: { parentURL?: string },
        nextResolve: (s: string, c?: { parentURL?: string }) => { url: string },
      ) => { url: string; shortCircuit?: boolean };
      load?: (
        url: string,
        context: { format?: string },
        nextLoad: (u: string, c?: { format?: string }) => { format: string; source?: unknown },
      ) => { format: string; source?: unknown; shortCircuit?: boolean };
    }) => void;
  };

  if (typeof moduleBuiltin.registerHooks === 'function') {
    if (!cachedEsbuildTransform) {
      const esbuild = createRequire(import.meta.url)(esbuildPath) as {
        transformSync: NonNullable<typeof cachedEsbuildTransform>;
      };
      cachedEsbuildTransform = esbuild.transformSync;
    }
    typelessRoots.add(rootPrefix);
    if (!typelessSyncHookInstalled) {
      const transformSync = cachedEsbuildTransform;
      moduleBuiltin.registerHooks({
        resolve(specifier, context, nextResolve) {
          if (context.parentURL && isUnderAnyTypelessRoot(context.parentURL)) {
            const resolved = resolveRelativeTsTarget(context.parentURL, specifier);
            if (resolved) {
              return { url: resolved, shortCircuit: true };
            }
          }
          return nextResolve(specifier, context);
        },
        load(url, context, nextLoad) {
          if (isUnderAnyTypelessRoot(url)) {
            const cleanUrl = url.split(/[?#]/, 1)[0] ?? url;
            if (
              cleanUrl.endsWith('.ts') ||
              cleanUrl.endsWith('.mts') ||
              cleanUrl.endsWith('.tsx')
            ) {
              const filePath = fileURLToPath(cleanUrl);
              const source = fs.readFileSync(filePath, 'utf-8');
              const loader = cleanUrl.endsWith('.tsx') ? 'tsx' : 'ts';
              const out = transformSync(source, {
                loader,
                format: 'esm',
                target: 'node22',
                sourcefile: filePath,
              });
              return { format: 'module', source: out.code, shortCircuit: true };
            }
          }
          return nextLoad(url, context);
        },
      });
      typelessSyncHookInstalled = true;
    }
    return true;
  }

  // Node 22.12–22.14: register an async hook once and update its root list over a MessagePort.
  if (!typelessAsyncSetup) {
    typelessAsyncSetup = (async (): Promise<MessagePort | null> => {
      const { port1, port2 } = new MessageChannel();
      const esbuildUrl = pathToFileURL(esbuildPath).href;
      const hookSrc = `
        import fs from "node:fs";
        import path from "node:path";
        import { fileURLToPath, pathToFileURL } from "node:url";
        import { transformSync } from ${JSON.stringify(esbuildUrl)};

        const roots = new Set();
        export function initialize(data) {
          const port = data.port;
          port.on("message", (msg) => {
            if (msg && typeof msg.addRoot === "string") {
              roots.add(msg.addRoot);
              port.postMessage({ ack: msg.id });
            }
          });
          port.unref();
        }
        function isUnderRoot(url) {
          if (!url || !url.startsWith("file://") || url.includes("/node_modules/")) return false;
          for (const prefix of roots) {
            if (url.startsWith(prefix)) return true;
          }
          return false;
        }
        export async function resolve(specifier, context, nextResolve) {
          if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL && isUnderRoot(context.parentURL)) {
            const qIdx = specifier.search(/[?#]/);
            const bare = qIdx === -1 ? specifier : specifier.slice(0, qIdx);
            const suffix = qIdx === -1 ? "" : specifier.slice(qIdx);
            const parentDir = path.dirname(fileURLToPath(context.parentURL));
            const candidate = path.resolve(parentDir, bare);
            const stat = fs.statSync(candidate, { throwIfNoEntry: false });
            if (!stat || !stat.isFile()) {
              const tries = bare.endsWith(".js")
                ? [candidate.slice(0, -3) + ".ts", candidate.slice(0, -3) + ".tsx"]
                : bare.endsWith(".mjs")
                  ? [candidate.slice(0, -4) + ".mts"]
                  : [candidate + ".ts", candidate + ".tsx", candidate + ".js", path.join(candidate, "index.ts"), path.join(candidate, "index.tsx"), path.join(candidate, "index.js")];
              for (const t of tries) {
                const st = fs.statSync(t, { throwIfNoEntry: false });
                if (st && st.isFile()) {
                  return { url: pathToFileURL(t).href + suffix, shortCircuit: true };
                }
              }
            }
          }
          return nextResolve(specifier, context);
        }
        export async function load(url, context, nextLoad) {
          if (isUnderRoot(url)) {
            const cleanUrl = url.split(/[?#]/, 1)[0] ?? url;
            if (cleanUrl.endsWith(".ts") || cleanUrl.endsWith(".mts") || cleanUrl.endsWith(".tsx")) {
              const filePath = fileURLToPath(cleanUrl);
              const source = fs.readFileSync(filePath, "utf-8");
              const loader = cleanUrl.endsWith(".tsx") ? "tsx" : "ts";
              const out = transformSync(source, { loader, format: "esm", target: "node22", sourcefile: filePath });
              return { format: "module", source: out.code, shortCircuit: true };
            }
          }
          return nextLoad(url, context);
        }
      `;
      registerEsmHooks(`data:text/javascript,${encodeURIComponent(hookSrc)}`, {
        data: { port: port2 },
        transferList: [port2],
      });
      port1.unref();
      return port1;
    })();
  }

  const port = await typelessAsyncSetup;
  if (!port) return false;
  const msgId = rootPrefix;
  await new Promise<void>((resolveAck) => {
    const onMessage = (msg: { ack?: string }) => {
      if (msg?.ack === msgId) {
        port.off('message', onMessage);
        resolveAck();
      }
    };
    port.on('message', onMessage);
    port.postMessage({ addRoot: rootPrefix, id: msgId });
  });
  typelessRoots.add(rootPrefix);
  return true;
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
 * Upfront loader preparation for a batch of discovered files.
 * - Never registers a TypeScript loader for plain `.js`-only apps (no TypeScript source files).
 * - For ESM apps (`"type": "module"`), registers `tsx/esm/api` once upfront before the first
 *   import (including mixed `.js` → `.ts` apps) so Node's ESM module cache never splits
 *   module identity or caches pre-tsx resolution failures.
 * - For non-ESM apps (no `"type": "module"`), ensures `tsx.register()` is inactive and
 *   activates the scoped ESM-preserving TypeScript hook for `appRoot` so `.ts` files and
 *   `.js` → `.ts` imports load as native ESM with single module identity on Node 22/24/26.
 */
export async function prepareTsLoader(
  appRoot: string,
  hasTypeScriptFiles: boolean,
): Promise<boolean> {
  const needsTs = hasTypeScriptFiles || hasTypeScriptSourceFiles(appRoot);
  if (!isNearestPackageEsm(appRoot)) {
    if (activeTsx) {
      await resetTsxLoader();
    }
    if (!needsTs) return false;
    return ensureTypelessEsmHook(appRoot);
  }
  if (!needsTs) {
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
 * - Compiled (`javascriptOnly`) imports always use Node's native loader without any TS hook.
 * - ESM (`"type": "module"`) apps register `tsx` upfront once per tsconfig whenever the
 *   target is TypeScript or the project contains TypeScript source files.
 * - Non-ESM (typeless or `"type": "commonjs"`) apps activate a scoped ESM-preserving TS
 *   hook for `appRoot` whenever TypeScript sources exist, avoiding CJS routing and duplicate
 *   evaluation across Node 22, 24, and 26.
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

  // Non-ESM package (no `"type": "module"`): keep global `tsx.register()` off and use the
  // scoped ESM-preserving TS hook so imports of ESM-only packages (`@plumbus/core`,
  // `@plumbus/voice`) and `.js` → `.ts` barrels work natively with single module identity.
  if (activeTsx) {
    await resetTsxLoader();
  }
  if (
    !options.prechecked &&
    (isTypeScript ||
      hasTypeScriptSourceFiles(appRoot) ||
      hasTypeScriptSourceFiles(path.dirname(filePath)))
  ) {
    await ensureTypelessEsmHook(appRoot);
  }
  return (await import(fileUrl)) as Record<string, unknown>;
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
