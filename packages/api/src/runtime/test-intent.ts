import { type BigIntStats, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import type { ApiTestConfig, ApiTestMode, CapabilityContract } from '@plumbus/core';
import type { ApiSuccessEnvelope } from './envelope.js';
import { FixturePathEscapeError, resolveContainedFixturePath } from './fixture-path.js';

interface CachedSafeReply {
  mtimeNs: bigint;
  ctimeNs: bigint;
  size: bigint;
  ino: bigint;
  dev: bigint;
  data: unknown;
}

const MAX_CACHED_FIXTURES_PER_SCHEMA = 64;
const MAX_FAST_CLONE_DEPTH = 64;
/**
 * Guard against coarse kernel filesystem mtime ticks (typically 1-4 ms on Linux) where
 * two writes of identical byte length within the same tick share identical mtimeNs/ctimeNs.
 */
const RACY_MTIME_WINDOW_MS = 10;

const safeReplyCache = new WeakMap<CapabilityContract['output'], Map<string, CachedSafeReply>>();

function isStatRacy(mtimeNs: bigint): boolean {
  const mtimeMs = Number(mtimeNs / 1_000_000n);
  const ageMs = Date.now() - mtimeMs;
  return ageMs >= -2 && ageMs < RACY_MTIME_WINDOW_MS;
}

function cloneSafeReplyData(value: unknown, depth = 0): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (depth >= MAX_FAST_CLONE_DEPTH) {
    return structuredClone(value);
  }
  if (Array.isArray(value)) {
    const len = value.length;
    const out = new Array<unknown>(len);
    const nextDepth = depth + 1;
    for (let i = 0; i < len; i++) {
      const item = value[i];
      out[i] =
        item !== null && typeof item === 'object' ? cloneSafeReplyData(item, nextDepth) : item;
    }
    return out;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto === Object.prototype || proto === null) {
    const out: Record<string, unknown> = proto === null ? Object.create(null) : {};
    const record = value as Record<string, unknown>;
    const nextDepth = depth + 1;
    for (const key in record) {
      if (Object.hasOwn(record, key)) {
        const prop = record[key];
        const cloned =
          prop !== null && typeof prop === 'object' ? cloneSafeReplyData(prop, nextDepth) : prop;
        if (key === '__proto__') {
          Object.defineProperty(out, key, {
            value: cloned,
            enumerable: true,
            writable: true,
            configurable: true,
          });
        } else {
          out[key] = cloned;
        }
      }
    }
    return out;
  }
  if (value instanceof Date) {
    return new Date(value.getTime());
  }
  return structuredClone(value);
}

export const TEST_INTENT_HEADER = 'x-plumbus-intent';
export const TEST_MODE_HEADER = 'x-plumbus-test-mode';

export function isTestIntent(
  headers: Record<string, string | string[] | undefined>,
  query: Record<string, unknown>,
  allowQueryIntent: boolean,
): boolean {
  const headerVal = headers[TEST_INTENT_HEADER];
  if (typeof headerVal === 'string' && headerVal.toLowerCase() === 'test') {
    return true;
  }
  if (allowQueryIntent && query.intent === 'test') {
    return true;
  }
  return false;
}

export function resolveTestMode(
  test: ApiTestConfig | undefined,
  headers: Record<string, string | string[] | undefined>,
): ApiTestMode | undefined {
  if (!test?.enabled) {
    return undefined;
  }

  const headerMode = headers[TEST_MODE_HEADER];
  if (typeof headerMode === 'string' && test.modes.includes(headerMode as ApiTestMode)) {
    return headerMode as ApiTestMode;
  }

  if (test.defaultMode && test.modes.includes(test.defaultMode)) {
    return test.defaultMode;
  }

  return test.modes[0];
}

export class FixtureSchemaMismatchError extends Error {
  constructor() {
    super('Test fixture does not match output schema');
    this.name = 'FixtureSchemaMismatchError';
  }
}

export class FixtureReadError extends Error {
  readonly causeCode?: string;

  constructor(cause?: unknown) {
    const code =
      typeof cause === 'object' &&
      cause !== null &&
      'code' in cause &&
      typeof (cause as { code: unknown }).code === 'string'
        ? (cause as { code: string }).code
        : undefined;
    super(
      code === 'ENOENT'
        ? 'Test fixture not found'
        : cause instanceof FixturePathEscapeError
          ? cause.message
          : 'Failed to read test fixture',
    );
    this.name = 'FixtureReadError';
    this.causeCode = code;
  }
}

export async function runSafeReply(
  cap: CapabilityContract,
  appRoot: string,
  fixturePath?: string,
): Promise<{ data: unknown; source: string; scenario?: string }> {
  const fixture = fixturePath ?? cap.api?.test?.safeReply?.fixture;
  if (!fixture) {
    throw new FixtureReadError();
  }

  let resolvedPath: string;
  try {
    resolvedPath = resolveContainedFixturePath(appRoot, fixture);
  } catch (err) {
    throw new FixtureReadError(err);
  }

  const schemaCache = safeReplyCache.get(cap.output);
  let fileStat: BigIntStats;
  try {
    fileStat = statSync(resolvedPath, { bigint: true });
  } catch (err) {
    schemaCache?.delete(resolvedPath);
    throw new FixtureReadError(err);
  }

  const cached = schemaCache?.get(resolvedPath);
  if (
    cached &&
    fileStat.isFile() &&
    cached.mtimeNs === fileStat.mtimeNs &&
    cached.ctimeNs === fileStat.ctimeNs &&
    cached.size === fileStat.size &&
    cached.ino === fileStat.ino &&
    cached.dev === fileStat.dev &&
    !isStatRacy(fileStat.mtimeNs)
  ) {
    if (schemaCache && schemaCache.size > 1) {
      schemaCache.delete(resolvedPath);
      schemaCache.set(resolvedPath, cached);
    }
    return {
      data: cloneSafeReplyData(cached.data),
      source: 'fixture',
      scenario: 'safe-reply',
    };
  }

  schemaCache?.delete(resolvedPath);

  let raw: string;
  try {
    raw = await readFile(resolvedPath, 'utf8');
  } catch (err) {
    throw new FixtureReadError(err);
  }

  let data: unknown;
  try {
    data = JSON.parse(raw) as unknown;
  } catch {
    throw new FixtureReadError();
  }

  const parsed = cap.output.safeParse(data);
  if (!parsed.success) {
    throw new FixtureSchemaMismatchError();
  }

  if (fileStat.isFile()) {
    try {
      const cachedCopy = cloneSafeReplyData(parsed.data);
      let targetCache = safeReplyCache.get(cap.output);
      if (!targetCache) {
        targetCache = new Map();
        safeReplyCache.set(cap.output, targetCache);
      } else if (targetCache.has(resolvedPath)) {
        targetCache.delete(resolvedPath);
      } else if (targetCache.size >= MAX_CACHED_FIXTURES_PER_SCHEMA) {
        const oldestKey = targetCache.keys().next().value;
        if (oldestKey !== undefined) {
          targetCache.delete(oldestKey);
        }
      }
      targetCache.set(resolvedPath, {
        mtimeNs: fileStat.mtimeNs,
        ctimeNs: fileStat.ctimeNs,
        size: fileStat.size,
        ino: fileStat.ino,
        dev: fileStat.dev,
        data: cachedCopy,
      });
    } catch {
      // Uncloneable Zod transform output: return uncached result with identical semantics.
    }
  }

  return {
    data: parsed.data,
    source: 'fixture',
    scenario: 'safe-reply',
  };
}

export function buildTestEnvelope<T>(
  data: T,
  mode: ApiTestMode,
  requestId: string,
  apiVersion: string,
  testMeta: { source?: string; scenario?: string },
): ApiSuccessEnvelope<T> {
  return {
    ok: true,
    intent: 'test',
    mode,
    data,
    test: {
      sideEffects: 'disabled',
      source: testMeta.source,
      scenario: testMeta.scenario,
      contractVersion: apiVersion,
    },
    meta: { requestId, apiVersion },
  };
}
