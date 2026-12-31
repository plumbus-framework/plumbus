import type { DecisionDefinition, DecisionRuntimeModule } from '@plumbus/ai-decision/types';
import { z } from 'zod';
import { PlumbusError } from '../errors/index.js';
import {
  importModuleWithTsxFallback,
  prepareTsLoader,
  releaseTsLoader,
} from '../runtime/ts-loader.js';
import {
  type DiscoveryFailure,
  describeDiscoveryFailure,
  formatDiscoveryFailure,
} from './discovery-failure.js';
// ── Resource Auto-Discovery ──
// Scans app/ directories for defineCapability, defineEntity, defineFlow,
// defineEvent, definePrompt exports and returns them.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { is } from 'drizzle-orm';
import { PgTable } from 'drizzle-orm/pg-core';
import type { CapabilityContract } from '../types/capability.js';
import type { EntityDefinition } from '../types/entity.js';
import type { EventDefinition } from '../types/event.js';
import type { FlowDefinition } from '../types/flow.js';
import type { PromptDefinition } from '../types/prompt.js';
import type { TranslationDefinition } from '../types/translation.js';

export interface DiscoveredResources {
  capabilities: CapabilityContract[];
  entities: EntityDefinition[];
  flows: FlowDefinition[];
  events: EventDefinition[];
  prompts: PromptDefinition[];
  decisions?: DecisionDefinition[];
  translations: TranslationDefinition[];
  schemas: Record<string, unknown>;
}

/** Resource directories whose import failures can be made fatal. `decisions/` is always strict. */
export type StrictDiscoveryDirectory =
  | 'capabilities'
  | 'entities'
  | 'flows'
  | 'events'
  | 'prompts'
  | 'translations'
  | 'schemas';

/** All resource subdirectories scanned under `app/`. */
export type DiscoveryDirectory = StrictDiscoveryDirectory | 'decisions' | 'schemas';

export interface DiscoverResourcesOptions {
  /**
   * Directories where a module that fails to import throws (naming the file)
   * instead of being skipped. Use `['flows']` when the result must be the
   * complete flow registry, e.g. for schedule reconciliation.
   */
  strict?: readonly StrictDiscoveryDirectory[];
  /**
   * Limit discovery to a subset of `app/` subdirectories. Unselected buckets
   * return empty arrays / `{}` without scanning or importing their files.
   */
  only?: readonly DiscoveryDirectory[];
  /**
   * Called once for each module that is skipped because it failed to import, in file order.
   * Default: one line per module on stderr.
   */
  onLoadError?: (failure: DiscoveryFailure) => void;
}

function unableToLoad(failure: DiscoveryFailure): PlumbusError {
  return new PlumbusError('validation', `Unable to load ${failure.kind} module: ${failure.file}`, {
    ...failure,
  });
}

function reportOnStderr(failure: DiscoveryFailure): void {
  console.error(`[plumbus] ${formatDiscoveryFailure(failure)}`);
}

/**
 * What one export contributes: the value itself, or — for a plain object or an
 * array that is not itself a resource — the values it holds, one level down.
 * Add-ons hand apps a collection (`export const paymentCapabilities =
 * payments.capabilities`), so enabling a feature needs no new export names.
 */
function exportedValues(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value === 'object' && value !== null && !('name' in value)) {
    const proto = Object.getPrototypeOf(value);
    if (proto === Object.prototype || proto === null) return Object.values(value);
  }
  return [value];
}

const DISCOVERY_IMPORT_CONCURRENCY = 12;

/** Subdirectory names that hold tests or test fixtures rather than runtime resources. */
const DISCOVERY_IGNORED_DIRS = new Set(['__tests__', 'tests', '__mocks__', '__fixtures__']);

function isDiscoverableResourceFile(relativePath: string): boolean {
  if (!relativePath.endsWith('.ts') && !relativePath.endsWith('.js')) return false;
  if (
    relativePath.endsWith('.d.ts') ||
    relativePath.endsWith('.test.ts') ||
    relativePath.endsWith('.test.js') ||
    relativePath.endsWith('.spec.ts') ||
    relativePath.endsWith('.spec.js')
  ) {
    return false;
  }
  return !relativePath.split(path.sep).some((segment) => DISCOVERY_IGNORED_DIRS.has(segment));
}

/**
 * The .ts/.js resource files under `dir`, sorted. Test files (`*.test.*`, `*.spec.*`, anything
 * under `__tests__/`, `tests/`, `__mocks__/`, or `__fixtures__/`) and `.d.ts` are skipped: they
 * are not runtime resources and cannot safely be imported outside the test runner.
 */
function listDiscoverableFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { recursive: true })
    .map((f) => String(f))
    .filter(isDiscoverableResourceFile)
    .sort();
}

function listSchemaFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) {
    return [];
  }
  return fs
    .readdirSync(dir)
    .filter(
      (f) =>
        (f.endsWith('.ts') || f.endsWith('.js')) &&
        !f.endsWith('.d.ts') &&
        !f.endsWith('.test.ts') &&
        !f.endsWith('.test.js') &&
        !f.endsWith('.spec.ts') &&
        !f.endsWith('.spec.js'),
    )
    .sort();
}

/**
 * Import a pre-listed sorted set of .ts/.js files from `dir` with bounded concurrency.
 * Results and errors are assembled in deterministic sorted path order (collections expanded,
 * each value once).
 */
async function scanDirFiles(
  dir: string,
  files: readonly string[],
  appRoot: string,
  kind: string,
  strict: boolean,
  onLoadError: (failure: DiscoveryFailure) => void,
): Promise<unknown[]> {
  if (files.length === 0) return [];

  const perFileValues: Array<unknown[] | undefined> = new Array(files.length);
  const perFileErrors: Array<DiscoveryFailure | undefined> = new Array(files.length);

  let nextIndex = 0;
  const workerCount = Math.min(DISCOVERY_IMPORT_CONCURRENCY, files.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < files.length) {
        const idx = nextIndex++;
        const file = files[idx];
        if (!file) continue;
        const filePath = path.join(dir, file);
        try {
          const mod = await importModuleWithTsxFallback(filePath, appRoot, { prechecked: true });
          const collected: unknown[] = [];
          for (const value of Object.values(mod)) {
            collected.push(...exportedValues(value));
          }
          perFileValues[idx] = collected;
        } catch (err) {
          perFileErrors[idx] = describeDiscoveryFailure(kind, file, err);
        }
      }
    }),
  );

  const exports: unknown[] = [];
  for (let i = 0; i < files.length; i++) {
    const failed = perFileErrors[i];
    if (failed) {
      if (strict) {
        throw unableToLoad(failed);
      }
      // Non-strict directories skip files that fail to import, but never silently.
      onLoadError(failed);
      continue;
    }
    const values = perFileValues[i];
    if (values) {
      exports.push(...values);
    }
  }
  // The same resource exported twice (by name and inside a collection) counts once.
  return [...new Set(exports)];
}

function isCapability(v: unknown): v is CapabilityContract {
  return (
    typeof v === 'object' &&
    v !== null &&
    'name' in v &&
    'kind' in v &&
    'domain' in v &&
    'handler' in v &&
    'effects' in v
  );
}

function isEntity(v: unknown): v is EntityDefinition {
  return (
    typeof v === 'object' &&
    v !== null &&
    'name' in v &&
    'fields' in v &&
    !('kind' in v) &&
    !('handler' in v) &&
    !('steps' in v) &&
    !('payload' in v) &&
    !('input' in v)
  );
}

function isFlow(v: unknown): v is FlowDefinition {
  return typeof v === 'object' && v !== null && 'name' in v && 'steps' in v && 'domain' in v;
}

function isEvent(v: unknown): v is EventDefinition {
  return (
    typeof v === 'object' &&
    v !== null &&
    'name' in v &&
    'payload' in v &&
    !('input' in v) &&
    !('handler' in v)
  );
}

function isPrompt(v: unknown): v is PromptDefinition {
  return (
    typeof v === 'object' &&
    v !== null &&
    'name' in v &&
    'input' in v &&
    'output' in v &&
    !('handler' in v) &&
    !('effects' in v)
  );
}

function isTranslation(v: unknown): v is TranslationDefinition {
  return (
    typeof v === 'object' &&
    v !== null &&
    'name' in v &&
    'defaultLocale' in v &&
    'locales' in v &&
    'messages' in v
  );
}

async function scanSchemaDirFiles(
  dir: string,
  files: readonly string[],
  appRoot: string,
  strict: boolean,
  onLoadError: (failure: DiscoveryFailure) => void,
): Promise<Record<string, unknown>> {
  if (files.length === 0) {
    return {};
  }

  const perFileEntries: Array<[string, unknown][] | undefined> = new Array(files.length);
  const perFileErrors: Array<DiscoveryFailure | undefined> = new Array(files.length);

  let nextIndex = 0;
  const workerCount = Math.min(DISCOVERY_IMPORT_CONCURRENCY, files.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < files.length) {
        const idx = nextIndex++;
        const file = files[idx];
        if (!file) continue;
        const filePath = path.join(dir, file);
        const fileBase = path.basename(file, path.extname(file));
        try {
          const mod = await importModuleWithTsxFallback(filePath, appRoot, { prechecked: true });
          const entries: [string, unknown][] = [];
          for (const [exportName, value] of Object.entries(mod)) {
            if (is(value, PgTable)) {
              entries.push([`${fileBase}.${exportName}`, value]);
            }
          }
          perFileEntries[idx] = entries;
        } catch (err) {
          perFileErrors[idx] = describeDiscoveryFailure('schema', file, err);
        }
      }
    }),
  );

  const schemas: Record<string, unknown> = {};
  for (let i = 0; i < files.length; i++) {
    const failed = perFileErrors[i];
    if (failed) {
      if (strict) throw unableToLoad(failed);
      onLoadError(failed);
      continue;
    }
    const entries = perFileEntries[i];
    if (entries) {
      for (const [key, value] of entries) {
        schemas[key] = value;
      }
    }
  }

  return schemas;
}

/**
 * Discover all Plumbus resources from the app/ directory.
 * Scans each subdirectory (capabilities, entities, flows, events, prompts)
 * and classifies exported values by type.
 *
 * @param appRoot - Path to the project root (default: process.cwd())
 * @param options - `strict` directories fail on import errors; the others skip the file and
 *   report it through `onLoadError` (default: stderr)
 */
export async function discoverResources(
  appRoot: string = process.cwd(),
  options: DiscoverResourcesOptions = {},
): Promise<DiscoveredResources> {
  const appDir = path.join(appRoot, 'app');
  const strict = new Set(options.strict ?? []);
  const selected = options.only ? new Set(options.only) : undefined;
  const include = (dir: DiscoveryDirectory) => !selected || selected.has(dir);
  const onLoadError = options.onLoadError ?? reportOnStderr;

  const capDir = path.join(appDir, 'capabilities');
  const entityDir = path.join(appDir, 'entities');
  const flowDir = path.join(appDir, 'flows');
  const eventDir = path.join(appDir, 'events');
  const promptDir = path.join(appDir, 'prompts');
  const decisionDir = path.join(appDir, 'decisions');
  const translationDir = path.join(appDir, 'translations');
  const schemaDir = path.join(appDir, 'schemas');

  const capFiles = include('capabilities') ? listDiscoverableFiles(capDir) : [];
  const entityFiles = include('entities') ? listDiscoverableFiles(entityDir) : [];
  const flowFiles = include('flows') ? listDiscoverableFiles(flowDir) : [];
  const eventFiles = include('events') ? listDiscoverableFiles(eventDir) : [];
  const promptFiles = include('prompts') ? listDiscoverableFiles(promptDir) : [];
  const decisionFiles = include('decisions') ? listDiscoverableFiles(decisionDir) : [];
  const translationFiles = include('translations') ? listDiscoverableFiles(translationDir) : [];
  const schemaFiles = include('schemas') ? listSchemaFiles(schemaDir) : [];

  // A resource written in JavaScript may still import TypeScript from elsewhere under app/.
  const listed = [
    capFiles,
    entityFiles,
    flowFiles,
    eventFiles,
    promptFiles,
    decisionFiles,
    translationFiles,
    schemaFiles,
  ].flat();
  const needsTsx =
    listed.some((file) => file.endsWith('.ts')) ||
    (listed.length > 0 && listDiscoverableFiles(appDir).some((file) => file.endsWith('.ts')));

  // Prepare the loader once, before the first import, so no module is resolved without it — but
  // only when TypeScript files are present: precompiled .js deployments never pay for tsx.
  if (needsTsx) await prepareTsLoader(appRoot, listed);

  const [
    capExports,
    entityExports,
    flowExports,
    eventExports,
    promptExports,
    decisionExports,
    translationExports,
    schemaExports,
  ] = await Promise.all([
    scanDirFiles(capDir, capFiles, appRoot, 'capability', strict.has('capabilities'), onLoadError),
    scanDirFiles(entityDir, entityFiles, appRoot, 'entity', strict.has('entities'), onLoadError),
    scanDirFiles(flowDir, flowFiles, appRoot, 'flow', strict.has('flows'), onLoadError),
    scanDirFiles(eventDir, eventFiles, appRoot, 'event', strict.has('events'), onLoadError),
    scanDirFiles(promptDir, promptFiles, appRoot, 'prompt', strict.has('prompts'), onLoadError),
    scanDirFiles(decisionDir, decisionFiles, appRoot, 'decision', true, onLoadError),
    scanDirFiles(
      translationDir,
      translationFiles,
      appRoot,
      'translation',
      strict.has('translations'),
      onLoadError,
    ),
    scanSchemaDirFiles(schemaDir, schemaFiles, appRoot, strict.has('schemas'), onLoadError),
  ]).finally(() => (needsTsx ? releaseTsLoader() : undefined));

  const decisions: DecisionDefinition[] = [];
  if (decisionExports.length > 0) {
    const packageName = '@plumbus/ai-decision';
    const runtime = (await import(packageName)) as DecisionRuntimeModule;
    const markerSchema = z.object({ kind: z.literal('decision') });
    for (const value of new Set(decisionExports)) {
      if (markerSchema.safeParse(value).success) {
        decisions.push(runtime.defineDecision(value as DecisionDefinition));
      }
    }
  }

  return {
    capabilities: capExports.filter(isCapability),
    entities: entityExports.filter(isEntity),
    flows: flowExports.filter(isFlow),
    events: eventExports.filter(isEvent),
    prompts: promptExports.filter(isPrompt),
    decisions,
    translations: translationExports.filter(isTranslation),
    schemas: schemaExports,
  };
}

/**
 * Synchronous check: does the app/ directory exist?
 * Useful for quick validation before attempting discovery.
 */
export function hasAppDirectory(appRoot: string = process.cwd()): boolean {
  return fs.existsSync(path.join(appRoot, 'app'));
}
