import * as fs from 'node:fs';
import { createRequire, register as registerEsmHooks } from 'node:module';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { MessageChannel, type MessagePort } from 'node:worker_threads';
import { ErrorCode, PlumbusError } from '@plumbus/core/errors';
import type { VoiceDefinition } from '../types/voice.js';

export interface DiscoverVoicesOptions {
  appRoot?: string;
  javascriptOnly?: boolean;
}

const VOICE_IMPORT_CONCURRENCY = 12;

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

interface VoiceTsxState {
  tsconfigPath: string | undefined;
  unregister: () => void | Promise<void>;
}

let activeVoiceTsx: VoiceTsxState | null = null;
let pendingVoiceTsx: {
  tsconfigPath: string | undefined;
  promise: Promise<boolean>;
} | null = null;

// Scoped ESM-preserving hook state for typeless / non-ESM app roots.
const typelessVoiceRoots = new Set<string>();
let typelessVoiceSyncHookInstalled = false;
let typelessVoiceAsyncSetup: Promise<MessagePort | null> | null = null;
let cachedVoiceEsbuildTransform:
  | ((
      input: string,
      options: { loader: 'ts' | 'tsx'; format: 'esm'; target: string; sourcefile: string },
    ) => { code: string })
  | null = null;

function isNearestPackageEsm(targetPath: string): boolean {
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

function hasTypeScriptSourceFiles(rootDir: string): boolean {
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

function findTsconfigPath(appRoot: string): string | undefined {
  const envTsconfig = process.env.TSX_TSCONFIG_PATH?.trim();
  if (envTsconfig) {
    const resolved = path.resolve(envTsconfig);
    if (fs.existsSync(resolved)) return resolved;
  }
  const candidate = path.join(path.resolve(appRoot), 'tsconfig.json');
  return fs.existsSync(candidate) ? candidate : undefined;
}

function isVoiceTsxActiveFor(tsconfigPath: string | undefined): boolean {
  if (!activeVoiceTsx) return false;
  return tsconfigPath === undefined || activeVoiceTsx.tsconfigPath === tsconfigPath;
}

async function resetVoiceTsxLoader(): Promise<void> {
  if (pendingVoiceTsx) {
    await pendingVoiceTsx.promise;
  }
  if (activeVoiceTsx) {
    const prev = activeVoiceTsx;
    activeVoiceTsx = null;
    await prev.unregister();
  }
}

async function ensureVoiceTsxRegistered(tsconfigPath: string | undefined): Promise<boolean> {
  if (isVoiceTsxActiveFor(tsconfigPath)) return true;
  if (pendingVoiceTsx && pendingVoiceTsx.tsconfigPath === tsconfigPath) {
    return pendingVoiceTsx.promise;
  }

  const pending: { tsconfigPath: string | undefined; promise: Promise<boolean> } = {
    tsconfigPath,
    promise: Promise.resolve(false),
  };
  pending.promise = (async (): Promise<boolean> => {
    try {
      if (activeVoiceTsx) {
        await activeVoiceTsx.unregister();
        activeVoiceTsx = null;
      }
      // Import tsx/esm/api via ESM exports (never createRequire().resolve, which picks
      // the CJS entry and fails on Node 22.12–22.22.2 and 24.0–24.11.0).
      const tsx = (await import('tsx/esm/api')) as {
        register: (opts?: { tsconfig?: string }) => () => void | Promise<void>;
      };
      const unregister = tsx.register(tsconfigPath ? { tsconfig: tsconfigPath } : undefined);
      activeVoiceTsx = { tsconfigPath, unregister };
      return true;
    } catch {
      // tsx unavailable — only natively supported voice modules can be imported
      return false;
    } finally {
      if (pendingVoiceTsx === pending) {
        pendingVoiceTsx = null;
      }
    }
  })();

  pendingVoiceTsx = pending;
  return pending.promise;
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

function isUnderAnyTypelessVoiceRoot(url: string): boolean {
  if (!url.startsWith('file://') || url.includes('/node_modules/')) return false;
  for (const prefix of typelessVoiceRoots) {
    if (url.startsWith(prefix)) return true;
  }
  return false;
}

function toRootPrefix(rootDir: string): string {
  const href = pathToFileURL(path.resolve(rootDir)).href;
  return href.endsWith('/') ? href : `${href}/`;
}

async function ensureTypelessVoiceEsmHook(appRoot: string): Promise<boolean> {
  const rootPrefix = toRootPrefix(appRoot);
  if (typelessVoiceRoots.has(rootPrefix)) return true;

  const esbuildPath = resolveEsbuildPath();
  if (!esbuildPath) return false;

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
    if (!cachedVoiceEsbuildTransform) {
      const esbuild = createRequire(import.meta.url)(esbuildPath) as {
        transformSync: NonNullable<typeof cachedVoiceEsbuildTransform>;
      };
      cachedVoiceEsbuildTransform = esbuild.transformSync;
    }
    typelessVoiceRoots.add(rootPrefix);
    if (!typelessVoiceSyncHookInstalled) {
      const transformSync = cachedVoiceEsbuildTransform;
      moduleBuiltin.registerHooks({
        resolve(specifier, context, nextResolve) {
          if (context.parentURL && isUnderAnyTypelessVoiceRoot(context.parentURL)) {
            const resolved = resolveRelativeTsTarget(context.parentURL, specifier);
            if (resolved) {
              return { url: resolved, shortCircuit: true };
            }
          }
          return nextResolve(specifier, context);
        },
        load(url, context, nextLoad) {
          if (isUnderAnyTypelessVoiceRoot(url)) {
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
      typelessVoiceSyncHookInstalled = true;
    }
    return true;
  }

  if (!typelessVoiceAsyncSetup) {
    typelessVoiceAsyncSetup = (async (): Promise<MessagePort | null> => {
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

  const port = await typelessVoiceAsyncSetup;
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
  typelessVoiceRoots.add(rootPrefix);
  return true;
}

function isVoiceDefinition(value: unknown): value is VoiceDefinition {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as VoiceDefinition).kind === 'voice' &&
    typeof (value as VoiceDefinition).name === 'string'
  );
}

async function scanVoicesDir(
  dir: string,
  appRoot: string,
  javascriptOnly = false,
): Promise<VoiceDefinition[]> {
  if (!fs.existsSync(dir)) return [];

  const files = fs
    .readdirSync(dir, { recursive: true })
    .map((entry) => String(entry))
    .filter(
      (file) =>
        ((!javascriptOnly && file.endsWith('.ts')) || file.endsWith('.js')) &&
        !file.endsWith('.d.ts') &&
        !file.endsWith('.test.ts') &&
        !file.endsWith('.test.js'),
    )
    .sort();

  if (files.length === 0) return [];

  const tsconfigPath = javascriptOnly ? undefined : findTsconfigPath(appRoot);
  const isEsm = !javascriptOnly && isNearestPackageEsm(appRoot);

  if (!javascriptOnly) {
    const hasTsFiles =
      files.some((file) => file.endsWith('.ts')) || hasTypeScriptSourceFiles(appRoot);
    if (isEsm) {
      if (hasTsFiles) {
        await ensureVoiceTsxRegistered(tsconfigPath);
      }
    } else {
      if (activeVoiceTsx) {
        await resetVoiceTsxLoader();
      }
      if (hasTsFiles) {
        await ensureTypelessVoiceEsmHook(appRoot);
      }
    }
  }

  const perFileVoices: Array<VoiceDefinition[] | undefined> = new Array(files.length);
  const perFileErrors: unknown[] = new Array(files.length);

  let nextIndex = 0;
  const workerCount = Math.min(VOICE_IMPORT_CONCURRENCY, files.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < files.length) {
        const idx = nextIndex++;
        const file = files[idx];
        if (!file) continue;
        const filePath = path.join(dir, file);
        const fileUrl = pathToFileURL(filePath).href;
        try {
          const mod = (await import(fileUrl)) as Record<string, unknown>;
          const collected: VoiceDefinition[] = [];
          for (const value of Object.values(mod)) {
            if (isVoiceDefinition(value)) {
              collected.push(value);
            }
          }
          perFileVoices[idx] = collected;
        } catch (error) {
          perFileErrors[idx] = error;
        }
      }
    }),
  );

  const voices: VoiceDefinition[] = [];
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    if (perFileErrors[i] !== undefined) {
      if (javascriptOnly) {
        throw new PlumbusError(
          ErrorCode.Validation,
          `Unable to load compiled voice module: ${file}`,
          { cause: String(perFileErrors[i]) },
        );
      }
      // skip modules that fail to import
      continue;
    }
    const collected = perFileVoices[i];
    if (collected) {
      voices.push(...collected);
    }
  }

  return voices;
}

export async function discoverVoices(
  options: DiscoverVoicesOptions = {},
): Promise<VoiceDefinition[]> {
  const appRoot = options.appRoot ?? process.cwd();
  const voicesDir = path.join(appRoot, 'app', 'voices');
  const discovered = await scanVoicesDir(voicesDir, appRoot, options.javascriptOnly);
  const byName = new Map(discovered.map((voice) => [voice.name, voice]));
  return [...byName.values()];
}
