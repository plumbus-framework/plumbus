import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ErrorCode, PlumbusError } from '@plumbus/core/errors';
import type { VoiceDefinition } from '../types/voice.js';

export interface DiscoverVoicesOptions {
  appRoot?: string;
  javascriptOnly?: boolean;
}

const VOICE_IMPORT_CONCURRENCY = 12;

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

interface VoiceTsxState {
  tsconfigPath: string | undefined;
  unregister: () => void | Promise<void>;
}

let activeVoiceTsx: VoiceTsxState | null = null;
let pendingVoiceTsx: {
  tsconfigPath: string | undefined;
  promise: Promise<boolean>;
} | null = null;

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

function shouldFallbackToTsx(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && TSX_FALLBACK_ERROR_CODES.has(code);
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

async function importVoiceWithTsImport(
  fileUrl: string,
  tsconfigPath: string | undefined,
): Promise<Record<string, unknown>> {
  const tsx = (await import('tsx/esm/api')) as {
    tsImport: (
      specifier: string,
      options: { parentURL: string; tsconfig?: string },
    ) => Promise<Record<string, unknown>>;
  };
  const mod = await tsx.tsImport(fileUrl, {
    parentURL: import.meta.url,
    ...(tsconfigPath ? { tsconfig: tsconfigPath } : {}),
  });
  return normalizeImportedModule(mod);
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
    if (isEsm) {
      const hasTsFiles =
        files.some((file) => file.endsWith('.ts')) || hasTypeScriptSourceFiles(appRoot);
      if (hasTsFiles) {
        await ensureVoiceTsxRegistered(tsconfigPath);
      }
    } else if (activeVoiceTsx) {
      await resetVoiceTsxLoader();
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
          let mod: Record<string, unknown>;
          if (javascriptOnly || isEsm) {
            mod = (await import(fileUrl)) as Record<string, unknown>;
          } else {
            try {
              mod = (await import(fileUrl)) as Record<string, unknown>;
            } catch (error) {
              if (shouldFallbackToTsx(error)) {
                mod = await importVoiceWithTsImport(fileUrl, tsconfigPath);
              } else {
                throw error;
              }
            }
          }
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
