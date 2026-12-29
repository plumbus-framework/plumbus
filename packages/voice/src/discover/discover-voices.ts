import * as fs from 'node:fs';
import { ErrorCode, PlumbusError } from '@plumbus/core/errors';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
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

interface VoiceTsxState {
  tsconfigPath: string | undefined;
  unregister: () => void | Promise<void>;
}

let activeVoiceTsx: VoiceTsxState | null = null;
let pendingVoiceTsx: {
  tsconfigPath: string | undefined;
  promise: Promise<boolean>;
} | null = null;

function hasNativeTypeStripping(): boolean {
  const features = process.features as { typescript?: string | boolean } | undefined;
  return Boolean(features?.typescript);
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

function stripJsoncCommentsAndTrailingCommas(raw: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    const next = raw[i + 1];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < raw.length && raw[i] !== '\n') i++;
      if (i < raw.length) out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i++;
      i++;
      continue;
    }
    out += ch;
  }
  return out.replace(/,\s*([}\]])/g, '$1');
}

function tsconfigFileHasPaths(tsconfigPath: string, depth = 0): boolean {
  if (depth > 5) return false;
  let parsed:
    | { compilerOptions?: { paths?: Record<string, unknown> }; extends?: string | string[] }
    | undefined;
  try {
    const raw = fs.readFileSync(tsconfigPath, 'utf-8');
    parsed = JSON.parse(stripJsoncCommentsAndTrailingCommas(raw)) as typeof parsed;
  } catch {
    return false;
  }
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

function shouldFallbackToTsx(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error instanceof SyntaxError) return true;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && TSX_FALLBACK_ERROR_CODES.has(code);
}

function isVoiceTsxActiveFor(tsconfigPath: string | undefined): boolean {
  if (!activeVoiceTsx) return false;
  return tsconfigPath === undefined || activeVoiceTsx.tsconfigPath === tsconfigPath;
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
      const require = createRequire(import.meta.url);
      const tsxPath = require.resolve('tsx/esm/api');
      const tsx = (await import(pathToFileURL(tsxPath).href)) as {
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
  if (!javascriptOnly) {
    const hasTsFiles = files.some((file) => file.endsWith('.ts'));
    if (
      hasTsFiles &&
      (!hasNativeTypeStripping() ||
        (tsconfigPath !== undefined && tsconfigFileHasPaths(tsconfigPath)))
    ) {
      await ensureVoiceTsxRegistered(tsconfigPath);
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
        const hadTsxBefore = !javascriptOnly && isVoiceTsxActiveFor(tsconfigPath);
        try {
          let mod: Record<string, unknown>;
          try {
            mod = (await import(fileUrl)) as Record<string, unknown>;
          } catch (error) {
            if (!javascriptOnly && !hadTsxBefore && shouldFallbackToTsx(error)) {
              const registered = await ensureVoiceTsxRegistered(tsconfigPath);
              if (registered) {
                // Append a query param so Node 22/24's ESM module cache does not
                // replay the pre-tsx failed ModuleJob for the same URL.
                mod = (await import(`${fileUrl}?plumbus_tsx_retry=1`)) as Record<string, unknown>;
              } else {
                throw error;
              }
            } else {
              throw error;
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
