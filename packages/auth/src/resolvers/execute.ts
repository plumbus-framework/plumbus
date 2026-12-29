import { performance } from 'node:perf_hooks';
import { IDENTIFIER_MAX_BYTES, USER_ID_MAX_BYTES } from '../config/constants.js';
import type {
  AuthorizationResolution,
  IdentityResolution,
  IdentityResolutionContext,
  ResolveAuthorization,
  ResolveIdentity,
} from './types.js';

export function withTimeout<T>(promise: PromiseLike<T> | T, ms: number): Promise<T> {
  const input = Promise.resolve(promise);
  if (!Number.isFinite(ms)) {
    return input;
  }
  const deadline = performance.now() + ms;
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    input.then(
      (value) => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        if (ms > 0 && performance.now() >= deadline) {
          reject(new Error('resolver_timeout'));
          return;
        }
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        reject(err);
      },
    );

    // Defer timer registration by one microtask: already-settled promises (e.g. cached
    // or in-memory resolvers) resolve before the microtask runs, avoiding a libuv
    // Timeout handle allocation and immediate clearTimeout on every request. Pending
    // promises strictly honor the entry monotonic deadline rather than extending it.
    queueMicrotask(() => {
      if (settled) return;
      const remaining = deadline - performance.now();
      if (remaining <= 0) {
        settled = true;
        reject(new Error('resolver_timeout'));
        return;
      }
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error('resolver_timeout'));
      }, remaining);
    });
  });
}

function exceedsMaxBytes(value: string, maxBytes: number): boolean {
  if (typeof value !== 'string') {
    throw new TypeError('value must be a string');
  }
  // Each UTF-16 code unit encodes to at most 3 UTF-8 bytes (surrogate pairs = 4 bytes / 2 units).
  return value.length * 3 > maxBytes && Buffer.byteLength(value, 'utf8') > maxBytes;
}

function normalizeStringList(values: unknown, maxCount: number, label: string): string[] {
  if (!Array.isArray(values)) {
    throw new Error(`${label} must be an array`);
  }
  const len = values.length;
  if (len > maxCount) {
    throw new Error(`${label} exceeds configured maximum`);
  }
  if (len === 0) {
    return [];
  }
  if (len === 1) {
    const entry = values[0];
    if (typeof entry !== 'string') {
      throw new Error(`${label} entries must be strings`);
    }
    const trimmed = entry.trim();
    if (exceedsMaxBytes(trimmed, IDENTIFIER_MAX_BYTES)) {
      throw new Error(`${label} entry exceeds maximum byte length`);
    }
    return [trimmed];
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < len; i++) {
    const entry = values[i];
    if (typeof entry !== 'string') {
      throw new Error(`${label} entries must be strings`);
    }
    const trimmed = entry.trim();
    if (exceedsMaxBytes(trimmed, IDENTIFIER_MAX_BYTES)) {
      throw new Error(`${label} entry exceeds maximum byte length`);
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

export async function executeResolveIdentity(
  resolve: ResolveIdentity,
  input: Parameters<ResolveIdentity>[0],
  timeoutMs: number,
  context: IdentityResolutionContext = {},
): Promise<IdentityResolution | { status: 'temporary' }> {
  try {
    const result = await withTimeout(resolve(input, Object.freeze({ ...context })), timeoutMs);
    if (!result || typeof result !== 'object') {
      throw new Error('malformed identity resolution');
    }
    if (result.status === 'admitted') {
      if (typeof result.userId !== 'string') {
        throw new Error('malformed identity resolution');
      }
      if (result.userId.length === 0 || exceedsMaxBytes(result.userId, USER_ID_MAX_BYTES)) {
        throw new Error('invalid userId');
      }
      return result;
    }
    if (result.status === 'denied') {
      return result;
    }
    throw new Error('malformed identity resolution');
  } catch (error) {
    if (error instanceof Error && error.message === 'resolver_timeout') {
      return { status: 'temporary' };
    }
    if (error instanceof Error && error.message === 'invalid userId') {
      return { status: 'denied' };
    }
    return { status: 'temporary' };
  }
}

export async function executeResolveAuthorization(
  resolve: ResolveAuthorization,
  input: Parameters<ResolveAuthorization>[0],
  timeoutMs: number,
  limits: { maxRoles: number; maxScopes: number },
): Promise<AuthorizationResolution | { status: 'temporary' }> {
  try {
    const result = await withTimeout(resolve(input), timeoutMs);
    if (!result || typeof result !== 'object') {
      throw new Error('malformed authorization resolution');
    }
    if (result.status === 'revoked') {
      return result;
    }
    if (result.status !== 'authorized') {
      throw new Error('malformed authorization resolution');
    }
    const roles = normalizeStringList(result.roles, limits.maxRoles, 'roles');
    const scopes = normalizeStringList(result.scopes, limits.maxScopes, 'scopes');
    let tenantId: string | undefined;
    if (result.tenantId !== undefined) {
      if (
        typeof result.tenantId !== 'string' ||
        exceedsMaxBytes(result.tenantId, IDENTIFIER_MAX_BYTES)
      ) {
        throw new Error('invalid tenantId');
      }
      tenantId = result.tenantId.trim();
    }
    return { status: 'authorized', roles, scopes, tenantId };
  } catch (error) {
    if (error instanceof Error && error.message === 'resolver_timeout') {
      return { status: 'temporary' };
    }
    return { status: 'temporary' };
  }
}
