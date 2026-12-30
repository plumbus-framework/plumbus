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

interface TsxLoaderState {
  active: { tsconfigPath: string | undefined; unregister: () => void | Promise<void> } | null;
  pending: { tsconfigPath: string | undefined; promise: Promise<boolean> } | null;
  /** Imports in progress in apps without `"type": "module"`. */
  users: number;
}

/**
 * One tsx registration per process, shared with `@plumbus/core` (same symbol and shape there).
 * Two active registrations break TypeScript files in apps without `"type": "module"`.
 */
const shared = globalThis as { [key: symbol]: TsxLoaderState | undefined };
const loaderKey = Symbol.for('@plumbus/tsx-loader');
const loader: TsxLoaderState = shared[loaderKey] ?? { active: null, pending: null, users: 0 };
shared[loaderKey] = loader;

function isNearestPackageEsm(directory: string): boolean {
  for (let dir = path.resolve(directory); ; dir = path.dirname(dir)) {
    const manifest = path.join(dir, 'package.json');
    if (fs.existsSync(manifest)) {
      try {
        return (
          (JSON.parse(fs.readFileSync(manifest, 'utf-8')) as { type?: unknown }).type === 'module'
        );
      } catch {
        return false;
      }
    }
    if (path.dirname(dir) === dir) return false;
  }
}

/**
 * An app without `"type": "module"` gets tsx unregistered again once nothing else is loading, so
 * another package that registers its own can still load the app's files.
 */
async function releaseVoiceTsx(): Promise<void> {
  loader.users = Math.max(0, loader.users - 1);
  if (loader.users > 0) return;
  await loader.pending?.promise;
  const active = loader.active;
  loader.active = null;
  await active?.unregister();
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
  if (!loader.active) return false;
  return tsconfigPath === undefined || loader.active.tsconfigPath === tsconfigPath;
}

async function ensureVoiceTsxRegistered(tsconfigPath: string | undefined): Promise<boolean> {
  if (isVoiceTsxActiveFor(tsconfigPath)) return true;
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
      // Import tsx/esm/api via ESM exports (never createRequire().resolve, which picks
      // the CJS entry and fails on Node 22.12–22.22.2 and 24.0–24.11.0).
      const tsx = (await import('tsx/esm/api')) as {
        register: (opts?: { tsconfig?: string }) => () => void | Promise<void>;
      };
      const unregister = tsx.register(tsconfigPath ? { tsconfig: tsconfigPath } : undefined);
      loader.active = { tsconfigPath, unregister };
      return true;
    } catch {
      // tsx unavailable — only natively supported voice modules can be imported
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

  // Outside compiled (JavaScript-only) workers, register tsx even when the directory has only
  // .js voices: they may import TypeScript helpers, path aliases or JSON elsewhere in the app.
  const releaseAfterwards = !javascriptOnly && !isNearestPackageEsm(appRoot);
  if (releaseAfterwards) loader.users += 1;
  if (!javascriptOnly) await ensureVoiceTsxRegistered(findTsconfigPath(appRoot));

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
  if (releaseAfterwards) await releaseVoiceTsx();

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
