import type { DecisionDefinition, DecisionRuntimeModule } from '@plumbus/ai-decision/types';
import { z } from 'zod';
import { PlumbusError } from '../errors/index.js';
import {
  type DiscoveryFailure,
  describeDiscoveryFailure,
  formatDiscoveryFailure,
} from './discovery-failure.js';
// ── Resource Auto-Discovery ──
// Scans app/ directories for defineCapability, defineEntity, defineFlow,
// defineEvent, definePrompt exports and returns them.

import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { CapabilityContract } from '../types/capability.js';
import type { EntityDefinition } from '../types/entity.js';
import type { EventDefinition } from '../types/event.js';
import type { FlowDefinition } from '../types/flow.js';
import type { PromptDefinition } from '../types/prompt.js';
import type { TranslationDefinition } from '../types/translation.js';
import { is } from 'drizzle-orm';
import { PgTable } from 'drizzle-orm/pg-core';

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

export interface DiscoverResourcesOptions {
  /**
   * Directories where a module that fails to import throws (naming the file)
   * instead of being skipped. Use `['flows']` when the result must be the
   * complete flow registry, e.g. for schedule reconciliation.
   */
  strict?: readonly StrictDiscoveryDirectory[];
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

/**
 * Scan a directory for .ts/.js files and dynamically import all exports.
 * Test files (`*.test.*`, `*.spec.*`, anything under `__tests__/`) and `.d.ts` are skipped:
 * they cannot be imported outside the test runner.
 * Imports run with bounded concurrency and results are assembled in deterministic
 * sorted path order (collections expanded, each value once).
 */
async function scanDir(
  dir: string,
  kind: string,
  strict: boolean,
  onLoadError: (failure: DiscoveryFailure) => void,
): Promise<unknown[]> {
  if (!fs.existsSync(dir)) return [];

  const files = fs
    .readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter(
      (f) =>
        (f.endsWith('.ts') || f.endsWith('.js')) &&
        !f.endsWith('.d.ts') &&
        !f.endsWith('.test.ts') &&
        !f.endsWith('.test.js') &&
        !f.endsWith('.spec.ts') &&
        !f.endsWith('.spec.js') &&
        !f.split(path.sep).includes('__tests__'),
    )
    .sort();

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
        const fileUrl = pathToFileURL(filePath).href;
        try {
          const mod = (await import(fileUrl)) as Record<string, unknown>;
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

async function scanSchemaDir(
  dir: string,
  strict: boolean,
  onLoadError: (failure: DiscoveryFailure) => void,
): Promise<Record<string, unknown>> {
  if (!fs.existsSync(dir)) {
    return {};
  }

  const files = fs
    .readdirSync(dir)
    .filter(
      (f) =>
        (f.endsWith('.ts') || f.endsWith('.js')) &&
        !f.endsWith('.d.ts') &&
        !f.endsWith('.test.ts') &&
        !f.endsWith('.test.js'),
    );

  const schemas: Record<string, unknown> = {};

  for (const file of files) {
    const filePath = path.join(dir, file);
    const fileUrl = pathToFileURL(filePath).href;
    const fileBase = path.basename(file, path.extname(file));
    try {
      const mod = (await import(fileUrl)) as Record<string, unknown>;
      for (const [exportName, value] of Object.entries(mod)) {
        if (is(value, PgTable)) {
          schemas[`${fileBase}.${exportName}`] = value;
        }
      }
    } catch (err) {
      const failed = describeDiscoveryFailure('schema', file, err);
      if (strict) throw unableToLoad(failed);
      onLoadError(failed);
    }
  }

  return schemas;
}

// Resolve tsx from the framework even when the consumer does not install it.
export async function registerTsx(): Promise<(() => void) | undefined> {
  try {
    const require = createRequire(import.meta.url);
    const tsx = await import(pathToFileURL(require.resolve('tsx/esm/api')).href);
    return tsx.register();
  } catch {
    return undefined; // JavaScript modules can still load.
  }
}

export function discoverScripts(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter(
      (f) =>
        (f.endsWith('.ts') || f.endsWith('.js')) &&
        !f.endsWith('.d.ts') &&
        !f.endsWith('.test.ts') &&
        !f.endsWith('.test.js'),
    )
    .sort()
    .map((f) => path.join(dir, f));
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
  const onLoadError = options.onLoadError ?? reportOnStderr;
  const scan = (dir: StrictDiscoveryDirectory, kind: string) =>
    scanDir(path.join(appDir, dir), kind, strict.has(dir), onLoadError);

  const unregister = await registerTsx();
  try {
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
      scan('capabilities', 'capability'),
      scan('entities', 'entity'),
      scan('flows', 'flow'),
      scan('events', 'event'),
      scan('prompts', 'prompt'),
      scanDir(path.join(appDir, 'decisions'), 'decision', true, onLoadError),
      scan('translations', 'translation'),
      scanSchemaDir(path.join(appDir, 'schemas'), strict.has('schemas'), onLoadError),
    ]);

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
  } finally {
    unregister?.();
  }
}
