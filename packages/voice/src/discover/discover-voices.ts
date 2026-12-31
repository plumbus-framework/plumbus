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
  active: { unregister: () => void | Promise<void> } | null;
  pending: Promise<boolean> | null;
  /** Loads in progress; tsx is unregistered when the last one ends. */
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

/** Node before 22.22.3, 24.0–24.11.0 and 25.0, where voice 0.7.0-beta.4 never got tsx registered. */
function isNodeWithoutReleasedTsx(): boolean {
  const [major = 0, minor = 0, patch = 0] = process.versions.node
    .split('.')
    .map((part) => Number.parseInt(part, 10));
  if (major === 22) return minor < 22 || (minor === 22 && patch < 3);
  if (major === 24) return minor < 11 || (minor === 11 && patch < 1);
  return major === 25 && minor < 1;
}

/**
 * True when Node itself must load the app's voices, without tsx. Registering tsx on those Node
 * releases breaks voices that work without it. Same rule as `usesNodeLoaderOnly` in
 * `@plumbus/core`, where it is explained.
 */
function usesNodeLoaderOnly(appRoot: string, files: readonly string[]): boolean {
  if (!isNodeWithoutReleasedTsx()) return false;
  const features = process.features as { typescript?: string | boolean } | undefined;
  if (features?.typescript || !isNearestPackageEsm(appRoot)) return true;
  return !files.some((file) => file.endsWith('.ts'));
}

/**
 * Unregister tsx once nothing else is loading, as in voice 0.7.0-beta.4, so that it does not change how
 * the running app resolves later imports. Same rule as `releaseTsLoader` in `@plumbus/core`.
 * Nothing may be awaited before `active` is cleared: a load starting meanwhile would still count on it.
 */
async function releaseVoiceTsx(): Promise<void> {
  loader.users = Math.max(0, loader.users - 1);
  if (loader.users > 0) return;
  const active = loader.active;
  loader.active = null;
  await active?.unregister();
}

/**
 * Register tsx, unless a load in progress has already. tsx picks the tsconfig itself, as in voice
 * 0.7.0-beta.4. Same rule as `ensureTsxRegistered` in `@plumbus/core`.
 */
function ensureVoiceTsxRegistered(): Promise<boolean> {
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
      // tsx unavailable — only natively supported voice modules can be imported
      return false;
    } finally {
      loader.pending = null;
    }
  })();
  return loader.pending;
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
  if (!javascriptOnly) loader.users += 1;
  if (!javascriptOnly && !usesNodeLoaderOnly(appRoot, files)) {
    await ensureVoiceTsxRegistered();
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
  if (!javascriptOnly) await releaseVoiceTsx();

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
