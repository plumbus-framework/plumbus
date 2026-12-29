import type { BrowserExtensionScaffoldConfig, GeneratedFile } from '../types.js';
import { EDITABLE_HEADER } from './constants.js';

export function generateClientAuth(): GeneratedFile {
  return {
    path: 'src/client/auth.ts',
    content: `${EDITABLE_HEADER}
// The background worker awaits authHeaders() and passes the current token to each
// call, including retries. The synchronous client has no ambient credentials.
export function getAuthHeaders(): Record<string, string> {
  return {};
}
`,
  };
}

export function generateAuthStore(config: BrowserExtensionScaffoldConfig): GeneratedFile {
  const base = config.apiBaseUrl.replace(/\/$/, '');
  return {
    path: 'src/auth-store.ts',
    content: `${EDITABLE_HEADER}
const API_BASE_URL = ${JSON.stringify(base)};
const TOKEN_STORAGE_KEY = 'plumbus_auth_token';
const USER_STORAGE_KEY = 'plumbus_auth_user';
const AUTH_STORAGE_LOCKS_KEY = Symbol.for('plumbus.extension.authStorageLocks');
const MAX_ROTATION_HISTORY = 16;

export type AuthState =
  | { status: 'anonymous' }
  | { status: 'authenticated'; token: string; user?: unknown }
  | { status: 'expired'; token: string; user?: unknown }
  | { status: 'refreshing'; token: string; user?: unknown }
  | { status: 'error'; reason: string };

export type RefreshTokenResult =
  | { status: 'refreshed'; token: string; user?: unknown }
  | { status: 'superseded'; state: AuthState }
  | { status: 'expired'; state: AuthState };

type RefreshAttempt =
  | { outcome: 'refreshed'; state: { status: 'authenticated'; token: string; user?: unknown } }
  | { outcome: 'superseded'; state: AuthState }
  | { outcome: 'expired'; state: AuthState };

type WebLockManager = {
  request<T>(name: string, callback: () => Promise<T>): Promise<T>;
};

type RefreshFlight = {
  generation: number;
  promise: Promise<RefreshAttempt>;
};

type RotatedTarget = {
  token: string;
  user?: unknown;
};

let authGeneration = 0;
const rotatedFromTo = new Map<string, RotatedTarget>();

/** Coalesce concurrent refresh calls per source token (avoids double-refresh on rotating backends). */
const refreshInFlightByToken = new Map<string, RefreshFlight>();

function resetRefreshTracking(): void {
  refreshInFlightByToken.clear();
  rotatedFromTo.clear();
}

function recordRotation(fromToken: string, toToken: string, user?: unknown): void {
  rotatedFromTo.delete(toToken);
  if (fromToken === toToken) return;
  rotatedFromTo.delete(fromToken);
  rotatedFromTo.set(fromToken, { token: toToken, user });
  while (rotatedFromTo.size > MAX_ROTATION_HISTORY) {
    const oldest = rotatedFromTo.keys().next().value;
    if (oldest === undefined) break;
    rotatedFromTo.delete(oldest);
  }
}

function resolveRotatedTarget(fromToken: string): RotatedTarget | null {
  let current = rotatedFromTo.get(fromToken);
  if (!current) return null;
  const visited = new Set<string>([fromToken]);
  while (!visited.has(current.token)) {
    visited.add(current.token);
    const next = rotatedFromTo.get(current.token);
    if (!next) break;
    current = next;
  }
  return current.token === fromToken ? null : current;
}

function isRotatedFromTo(fromToken: string, toToken: string): RotatedTarget | null {
  if (fromToken === toToken) return null;
  let current = rotatedFromTo.get(fromToken);
  const visited = new Set<string>([fromToken]);
  while (current) {
    if (current.token === toToken) return current;
    if (visited.has(current.token)) break;
    visited.add(current.token);
    current = rotatedFromTo.get(current.token);
  }
  return null;
}

function getActiveFlight(token: string, generation: number = authGeneration): RefreshFlight | null {
  const flight = refreshInFlightByToken.get(token);
  if (!flight || flight.generation !== generation || generation !== authGeneration) {
    return null;
  }
  return flight;
}

function findActiveFlightForLineage(
  fromToken: string,
  generation: number = authGeneration,
): RefreshFlight | null {
  if (generation !== authGeneration) return null;
  const direct = getActiveFlight(fromToken, generation);
  if (direct) return direct;
  const rotated = resolveRotatedTarget(fromToken);
  if (rotated) {
    const downstream = getActiveFlight(rotated.token, generation);
    if (downstream) return downstream;
  }
  return null;
}

function getStorageQueueMap(): WeakMap<object, Promise<void>> {
  const host = globalThis as Record<symbol, unknown>;
  let map = host[AUTH_STORAGE_LOCKS_KEY] as WeakMap<object, Promise<void>> | undefined;
  if (!map) {
    map = new WeakMap<object, Promise<void>>();
    host[AUTH_STORAGE_LOCKS_KEY] = map;
  }
  return map;
}

async function withLocalStorageQueue<T>(fn: () => Promise<T>): Promise<T> {
  const storageKey = browser.storage.local as object;
  const queues = getStorageQueueMap();
  const prev = queues.get(storageKey) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => current);
  queues.set(storageKey, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (queues.get(storageKey) === tail) {
      queues.delete(storageKey);
    }
  }
}

async function withAuthStorageLock<T>(fn: () => Promise<T>): Promise<T> {
  const locks =
    typeof navigator !== 'undefined'
      ? (navigator as unknown as { locks?: WebLockManager }).locks
      : undefined;
  if (locks && typeof locks.request === 'function') {
    return locks.request('plumbus:auth-store', () => withLocalStorageQueue(fn));
  }
  return withLocalStorageQueue(fn);
}

async function readTokenRaw(): Promise<string | null> {
  const data = await browser.storage.local.get([TOKEN_STORAGE_KEY]);
  const raw = data[TOKEN_STORAGE_KEY];
  return typeof raw === 'string' && raw.length > 0 ? raw : null;
}

async function readStorageRaw(): Promise<{ token?: string; user?: unknown }> {
  const data = await browser.storage.local.get([TOKEN_STORAGE_KEY, USER_STORAGE_KEY]);
  const rawToken = data[TOKEN_STORAGE_KEY];
  const token = typeof rawToken === 'string' && rawToken.length > 0 ? rawToken : undefined;
  const user = data[USER_STORAGE_KEY];
  return { token, user };
}

async function writeStorageRaw(token: string, user?: unknown): Promise<void> {
  if (user !== undefined) {
    await browser.storage.local.set({
      [TOKEN_STORAGE_KEY]: token,
      [USER_STORAGE_KEY]: user,
    });
  } else {
    await browser.storage.local.set({ [TOKEN_STORAGE_KEY]: token });
    await browser.storage.local.remove([USER_STORAGE_KEY]);
  }
}

async function removeStorageRaw(): Promise<void> {
  await browser.storage.local.remove([TOKEN_STORAGE_KEY, USER_STORAGE_KEY]);
}

function toAuthState(stored: { token?: string; user?: unknown }): AuthState {
  if (!stored.token) return { status: 'anonymous' };
  return { status: 'authenticated', token: stored.token, user: stored.user };
}

async function readAuthStateLocked(): Promise<AuthState> {
  return withAuthStorageLock(async () => toAuthState(await readStorageRaw()));
}

function toRefreshTokenResult(attempt: RefreshAttempt): RefreshTokenResult {
  if (attempt.outcome === 'refreshed') {
    return { status: 'refreshed', token: attempt.state.token, user: attempt.state.user };
  }
  if (attempt.outcome === 'superseded') {
    return { status: 'superseded', state: attempt.state };
  }
  return { status: 'expired', state: attempt.state };
}

export async function getAuthState(): Promise<AuthState> {
  return toAuthState(await readStorageRaw());
}

export async function setAuthToken(token: string, user?: unknown): Promise<void> {
  authGeneration += 1;
  resetRefreshTracking();
  await withAuthStorageLock(async () => {
    await writeStorageRaw(token, user);
    authGeneration += 1;
    resetRefreshTracking();
  });
}

export async function clearAuth(): Promise<void> {
  authGeneration += 1;
  resetRefreshTracking();
  await withAuthStorageLock(async () => {
    await removeStorageRaw();
    authGeneration += 1;
    resetRefreshTracking();
  });
}

export async function clearAuthIfToken(expectedToken: string): Promise<boolean> {
  const startGeneration = authGeneration;
  return withAuthStorageLock(async () => {
    if (startGeneration !== authGeneration) {
      return false;
    }
    if (
      findActiveFlightForLineage(expectedToken, startGeneration) ||
      resolveRotatedTarget(expectedToken)
    ) {
      return false;
    }
    const currentToken = await readTokenRaw();
    if (currentToken !== expectedToken || startGeneration !== authGeneration) {
      return false;
    }
    if (
      findActiveFlightForLineage(expectedToken, startGeneration) ||
      resolveRotatedTarget(expectedToken)
    ) {
      return false;
    }
    authGeneration += 1;
    resetRefreshTracking();
    await removeStorageRaw();
    return true;
  });
}

export async function authHeaders(): Promise<Record<string, string>> {
  const token = await readTokenRaw();
  return token ? { Authorization: \`Bearer \${token}\` } : {};
}

async function readPostMutationAttempt(): Promise<RefreshAttempt> {
  const after = await withAuthStorageLock(() => readStorageRaw());
  if (!after.token) {
    return { outcome: 'expired', state: { status: 'anonymous' } };
  }
  return {
    outcome: 'superseded',
    state: { status: 'authenticated', token: after.token, user: after.user },
  };
}

async function resolveExistingRotation(
  expectedToken: string,
  generation: number,
): Promise<RefreshAttempt> {
  const activeFlight = findActiveFlightForLineage(expectedToken, generation);
  if (activeFlight) {
    return activeFlight.promise;
  }
  const current = await readAuthStateLocked();
  if (current.status !== 'authenticated') {
    return { outcome: 'expired', state: current };
  }
  if (generation !== authGeneration) {
    return { outcome: 'superseded', state: current };
  }
  const activeAfterRead = findActiveFlightForLineage(expectedToken, generation);
  if (activeAfterRead) {
    return activeAfterRead.promise;
  }
  const matched = isRotatedFromTo(expectedToken, current.token);
  if (matched) {
    return {
      outcome: 'refreshed',
      state: { status: 'authenticated', token: current.token, user: matched.user ?? current.user },
    };
  }
  return { outcome: 'superseded', state: current };
}

async function clearRefreshOnFailure(
  startToken: string,
  startUser: unknown,
  startGeneration: number,
): Promise<RefreshAttempt> {
  let needsPostLockRead = false;
  const lockedResult = await withAuthStorageLock(async (): Promise<RefreshAttempt | null> => {
    if (startGeneration !== authGeneration) {
      needsPostLockRead = true;
      return null;
    }
    const current = await readStorageRaw();
    if (startGeneration !== authGeneration) {
      needsPostLockRead = true;
      return null;
    }
    if (!current.token) {
      authGeneration += 1;
      resetRefreshTracking();
      return { outcome: 'expired', state: { status: 'anonymous' } };
    }
    if (current.token !== startToken) {
      const matched = isRotatedFromTo(startToken, current.token);
      if (matched) {
        return {
          outcome: 'refreshed',
          state: { status: 'authenticated', token: current.token, user: matched.user ?? current.user },
        };
      }
      return {
        outcome: 'superseded',
        state: { status: 'authenticated', token: current.token, user: current.user },
      };
    }
    await removeStorageRaw();
    if (startGeneration !== authGeneration) {
      needsPostLockRead = true;
      return null;
    }
    authGeneration += 1;
    resetRefreshTracking();
    return {
      outcome: 'expired',
      state: { status: 'expired', token: startToken, user: startUser },
    };
  });
  if (!needsPostLockRead && lockedResult) {
    return lockedResult;
  }
  return readPostMutationAttempt();
}

async function refreshAuthOnce(
  token: string,
  user: unknown,
  generation: number,
): Promise<RefreshAttempt> {
  if (generation !== authGeneration) {
    return readPostMutationAttempt();
  }
  if (resolveRotatedTarget(token)) {
    return resolveExistingRotation(token, generation);
  }

  const response = await fetch(\`\${API_BASE_URL}/api/auth/refresh\`, {
    method: 'POST',
    headers: { Authorization: \`Bearer \${token}\` },
  });

  if (!response.ok) {
    return clearRefreshOnFailure(token, user, generation);
  }

  const data = (await response.json()) as { token?: unknown; user?: unknown };
  const nextToken = typeof data?.token === 'string' && data.token.length > 0 ? data.token : null;
  if (!nextToken) {
    return clearRefreshOnFailure(token, user, generation);
  }

  let needsPostLockRead = false;
  const lockedResult = await withAuthStorageLock(async (): Promise<RefreshAttempt | null> => {
    if (generation !== authGeneration) {
      needsPostLockRead = true;
      return null;
    }
    const current = await readStorageRaw();
    if (generation !== authGeneration) {
      needsPostLockRead = true;
      return null;
    }
    if (!current.token) {
      authGeneration += 1;
      resetRefreshTracking();
      return { outcome: 'expired', state: { status: 'anonymous' } };
    }
    if (current.token !== token) {
      const matched = isRotatedFromTo(token, current.token);
      if (matched) {
        return {
          outcome: 'refreshed',
          state: { status: 'authenticated', token: current.token, user: matched.user ?? current.user },
        };
      }
      return {
        outcome: 'superseded',
        state: { status: 'authenticated', token: current.token, user: current.user },
      };
    }
    const nextUser = data.user !== undefined ? data.user : (current.user ?? user);
    await writeStorageRaw(nextToken, nextUser);
    if (generation !== authGeneration) {
      needsPostLockRead = true;
      return null;
    }
    recordRotation(token, nextToken, nextUser);
    return {
      outcome: 'refreshed',
      state: { status: 'authenticated', token: nextToken, user: nextUser },
    };
  });

  if (!needsPostLockRead && lockedResult) {
    return lockedResult;
  }
  return readPostMutationAttempt();
}

function startOrJoinRefresh(
  token: string,
  user: unknown,
  generation: number,
): Promise<RefreshAttempt> {
  if (generation !== authGeneration) {
    return readPostMutationAttempt();
  }
  const existing = findActiveFlightForLineage(token, generation);
  if (existing) {
    return existing.promise;
  }
  if (resolveRotatedTarget(token)) {
    return resolveExistingRotation(token, generation);
  }
  const flight: RefreshFlight = {
    generation,
    promise: Promise.resolve({ outcome: 'expired', state: { status: 'anonymous' } }),
  };
  const run = refreshAuthOnce(token, user, generation).finally(() => {
    if (refreshInFlightByToken.get(token) === flight) {
      refreshInFlightByToken.delete(token);
    }
  });
  flight.promise = run;
  refreshInFlightByToken.set(token, flight);
  return run;
}

export async function refreshAuth(): Promise<AuthState> {
  const generation = authGeneration;
  const { token, user } = await readStorageRaw();
  if (generation !== authGeneration) return readAuthStateLocked();
  if (!token) return { status: 'anonymous' };
  const attempt = await startOrJoinRefresh(token, user, generation);
  return attempt.state;
}

export async function refreshAuthForToken(expectedToken: string): Promise<RefreshTokenResult> {
  const generation = authGeneration;
  const initialFlight = findActiveFlightForLineage(expectedToken, generation);
  if (initialFlight) {
    return toRefreshTokenResult(await initialFlight.promise);
  }
  if (resolveRotatedTarget(expectedToken)) {
    return toRefreshTokenResult(await resolveExistingRotation(expectedToken, generation));
  }

  const { token, user } = await readStorageRaw();

  const postReadFlight = findActiveFlightForLineage(expectedToken, generation);
  if (postReadFlight) {
    return toRefreshTokenResult(await postReadFlight.promise);
  }

  if (generation !== authGeneration) {
    const current = await readAuthStateLocked();
    if (current.status !== 'authenticated') {
      return { status: 'expired', state: current };
    }
    return { status: 'superseded', state: current };
  }

  if (resolveRotatedTarget(expectedToken)) {
    return toRefreshTokenResult(await resolveExistingRotation(expectedToken, generation));
  }

  if (!token) {
    return { status: 'expired', state: { status: 'anonymous' } };
  }

  if (token !== expectedToken) {
    return { status: 'superseded', state: { status: 'authenticated', token, user } };
  }

  return toRefreshTokenResult(await startOrJoinRefresh(token, user, generation));
}

export async function logout(): Promise<void> {
  const headers = await authHeaders();
  await clearAuth();
  try {
    await fetch(\`\${API_BASE_URL}/api/auth/logout\`, {
      method: 'POST',
      headers,
    });
  } catch {
    // best-effort
  }
}
`,
  };
}
