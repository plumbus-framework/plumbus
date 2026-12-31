import type { BigIntStats } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import type { ApiTestConfig, ApiTestMode, CapabilityContract } from '@plumbus/core';
import type { ApiSuccessEnvelope } from './envelope.js';
import { FixturePathEscapeError, resolveContainedFixturePath } from './fixture-path.js';

interface CachedFixtureJson {
  mtimeNs: bigint;
  ctimeNs: bigint;
  size: bigint;
  ino: bigint;
  dev: bigint;
  data: unknown;
}

const MAX_CACHED_FIXTURES = 64;
const MAX_FAST_CLONE_DEPTH = 64;
/**
 * Guard against coarse kernel filesystem mtime/ctime ticks (typically 1-4 ms on Linux) where
 * two writes of identical byte length within the same tick share identical mtimeNs/ctimeNs.
 */
const RACY_MTIME_WINDOW_MS = 10;
const RACY_MTIME_WINDOW_NS = BigInt(RACY_MTIME_WINDOW_MS) * 1_000_000n;

const fixtureJsonCache = new Map<string, CachedFixtureJson>();

function statsMatch(
  a: Pick<CachedFixtureJson, 'mtimeNs' | 'ctimeNs' | 'size' | 'ino' | 'dev'>,
  b: BigIntStats,
): boolean {
  return (
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs &&
    a.size === b.size &&
    a.ino === b.ino &&
    a.dev === b.dev
  );
}

function isStatSettled(fileStat: BigIntStats, checkedAtNs: bigint): boolean {
  const latestNs = fileStat.mtimeNs > fileStat.ctimeNs ? fileStat.mtimeNs : fileStat.ctimeNs;
  return latestNs <= checkedAtNs - RACY_MTIME_WINDOW_NS;
}

function setCachedFixture(resolvedPath: string, entry: CachedFixtureJson): void {
  if (fixtureJsonCache.has(resolvedPath)) {
    fixtureJsonCache.delete(resolvedPath);
  } else if (fixtureJsonCache.size >= MAX_CACHED_FIXTURES) {
    const oldestKey = fixtureJsonCache.keys().next().value;
    if (oldestKey !== undefined) {
      fixtureJsonCache.delete(oldestKey);
    }
  }
  fixtureJsonCache.set(resolvedPath, entry);
}

function cloneJsonValueIterative(root: object): unknown {
  const rootClone: Record<string, unknown> | unknown[] = Array.isArray(root)
    ? new Array<unknown>(root.length)
    : {};
  const stack: Array<{ source: object; target: Record<string, unknown> | unknown[] }> = [
    { source: root, target: rootClone },
  ];

  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) {
      break;
    }
    const { source, target } = current;
    if (Array.isArray(source)) {
      const targetArr = target as unknown[];
      for (let i = 0; i < source.length; i++) {
        const item = source[i];
        if (item !== null && typeof item === 'object') {
          const childClone: Record<string, unknown> | unknown[] = Array.isArray(item)
            ? new Array<unknown>(item.length)
            : {};
          targetArr[i] = childClone;
          stack.push({ source: item, target: childClone });
        } else {
          targetArr[i] = item;
        }
      }
    } else {
      const sourceObj = source as Record<string, unknown>;
      const targetObj = target as Record<string, unknown>;
      for (const key in sourceObj) {
        if (Object.hasOwn(sourceObj, key)) {
          const prop = sourceObj[key];
          let clonedProp: unknown;
          if (prop !== null && typeof prop === 'object') {
            const childClone: Record<string, unknown> | unknown[] = Array.isArray(prop)
              ? new Array<unknown>(prop.length)
              : {};
            clonedProp = childClone;
            stack.push({ source: prop, target: childClone });
          } else {
            clonedProp = prop;
          }
          if (key === '__proto__') {
            Object.defineProperty(targetObj, key, {
              value: clonedProp,
              enumerable: true,
              writable: true,
              configurable: true,
            });
          } else {
            targetObj[key] = clonedProp;
          }
        }
      }
    }
  }

  return rootClone;
}

function cloneJsonValue(value: unknown, depth = 0): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (depth >= MAX_FAST_CLONE_DEPTH) {
    return cloneJsonValueIterative(value);
  }
  if (Array.isArray(value)) {
    const len = value.length;
    const out = new Array<unknown>(len);
    const nextDepth = depth + 1;
    for (let i = 0; i < len; i++) {
      const item = value[i];
      out[i] = item !== null && typeof item === 'object' ? cloneJsonValue(item, nextDepth) : item;
    }
    return out;
  }
  const out: Record<string, unknown> = {};
  const record = value as Record<string, unknown>;
  const nextDepth = depth + 1;
  for (const key in record) {
    if (Object.hasOwn(record, key)) {
      const prop = record[key];
      const cloned =
        prop !== null && typeof prop === 'object' ? cloneJsonValue(prop, nextDepth) : prop;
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

  const checkedAtNs = BigInt(Date.now()) * 1_000_000n;
  let statBefore: BigIntStats;
  try {
    statBefore = await stat(resolvedPath, { bigint: true });
  } catch (err) {
    fixtureJsonCache.delete(resolvedPath);
    throw new FixtureReadError(err);
  }

  const cached = fixtureJsonCache.get(resolvedPath);
  if (
    cached &&
    statBefore.isFile() &&
    statsMatch(cached, statBefore) &&
    isStatSettled(statBefore, checkedAtNs)
  ) {
    if (fixtureJsonCache.size > 1) {
      fixtureJsonCache.delete(resolvedPath);
      fixtureJsonCache.set(resolvedPath, cached);
    }
    const parsed = cap.output.safeParse(cloneJsonValue(cached.data));
    if (!parsed.success) {
      throw new FixtureSchemaMismatchError();
    }
    return {
      data: parsed.data,
      source: 'fixture',
      scenario: 'safe-reply',
    };
  }

  fixtureJsonCache.delete(resolvedPath);

  let raw: string;
  try {
    raw = await readFile(resolvedPath, 'utf8');
  } catch (err) {
    throw new FixtureReadError(err);
  }

  let statAfter: BigIntStats | undefined;
  try {
    statAfter = await stat(resolvedPath, { bigint: true });
  } catch {
    statAfter = undefined;
  }

  let rawData: unknown;
  try {
    rawData = JSON.parse(raw) as unknown;
  } catch {
    throw new FixtureReadError();
  }

  const canCache =
    statAfter !== undefined &&
    statBefore.isFile() &&
    statAfter.isFile() &&
    statsMatch(statBefore, statAfter) &&
    isStatSettled(statAfter, checkedAtNs);

  const cachedCopy = canCache ? cloneJsonValue(rawData) : undefined;

  const parsed = cap.output.safeParse(rawData);
  if (!parsed.success) {
    throw new FixtureSchemaMismatchError();
  }

  if (canCache && statAfter !== undefined) {
    setCachedFixture(resolvedPath, {
      mtimeNs: statAfter.mtimeNs,
      ctimeNs: statAfter.ctimeNs,
      size: statAfter.size,
      ino: statAfter.ino,
      dev: statAfter.dev,
      data: cachedCopy,
    });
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
