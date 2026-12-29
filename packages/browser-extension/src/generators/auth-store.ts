import type { BrowserExtensionScaffoldConfig, GeneratedFile } from '../types.js';
import { EDITABLE_HEADER } from './constants.js';

export function generateAuthStore(config: BrowserExtensionScaffoldConfig): GeneratedFile {
  const base = config.apiBaseUrl.replace(/\/$/, '');
  return {
    path: 'src/auth-store.ts',
    content: `${EDITABLE_HEADER}
const API_BASE_URL = ${JSON.stringify(base)};
const TOKEN_STORAGE_KEY = 'plumbus_auth_token';
const USER_STORAGE_KEY = 'plumbus_auth_user';

export type AuthState =
  | { status: 'anonymous' }
  | { status: 'authenticated'; token: string; user?: unknown }
  | { status: 'expired'; token: string; user?: unknown }
  | { status: 'refreshing'; token: string; user?: unknown }
  | { status: 'error'; reason: string };

/**
 * In-memory token cache for hot-path authHeaders() calls.
 * - undefined: cache cold (reads TOKEN_STORAGE_KEY from browser.storage.local)
 * - null: known unauthenticated
 * - string: known bearer token
 */
let cachedToken: string | null | undefined = undefined;
let tokenVersion = 0;
let storageListenerRegistered = false;

interface StorageChangeEvent {
  addListener(
    listener: (
      changes: Record<string, { oldValue?: unknown; newValue?: unknown }>,
      areaName: string,
    ) => void,
  ): void;
}

function ensureStorageChangeListener(): void {
  if (storageListenerRegistered) return;
  if (typeof browser === 'undefined') return;
  const storage = browser.storage as unknown as { onChanged?: StorageChangeEvent } | undefined;
  if (!storage?.onChanged?.addListener) return;
  storageListenerRegistered = true;
  storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local') return;
    if (TOKEN_STORAGE_KEY in changes) {
      const next = changes[TOKEN_STORAGE_KEY]?.newValue;
      tokenVersion++;
      cachedToken = typeof next === 'string' && next.length > 0 ? next : null;
    }
  });
}

ensureStorageChangeListener();

async function readToken(): Promise<string | null> {
  ensureStorageChangeListener();
  if (cachedToken !== undefined) {
    return cachedToken;
  }
  const version = tokenVersion;
  const data = await browser.storage.local.get([TOKEN_STORAGE_KEY]);
  const raw = data[TOKEN_STORAGE_KEY];
  const token = typeof raw === 'string' && raw.length > 0 ? raw : null;
  if (tokenVersion === version) {
    cachedToken = token;
  }
  return token;
}

async function readStorage(): Promise<{ token?: string; user?: unknown }> {
  ensureStorageChangeListener();
  const version = tokenVersion;
  const data = await browser.storage.local.get([TOKEN_STORAGE_KEY, USER_STORAGE_KEY]);
  const rawToken = data[TOKEN_STORAGE_KEY];
  const token = typeof rawToken === 'string' && rawToken.length > 0 ? rawToken : undefined;
  if (tokenVersion === version) {
    cachedToken = token ?? null;
  }
  const user = data[USER_STORAGE_KEY];
  return { token, user };
}

export async function getAuthState(): Promise<AuthState> {
  const { token, user } = await readStorage();
  if (!token) return { status: 'anonymous' };
  return { status: 'authenticated', token, user };
}

export async function setAuthToken(token: string, user?: unknown): Promise<void> {
  ensureStorageChangeListener();
  await browser.storage.local.set({
    [TOKEN_STORAGE_KEY]: token,
    ...(user !== undefined ? { [USER_STORAGE_KEY]: user } : {}),
  });
  tokenVersion++;
  cachedToken = token.length > 0 ? token : null;
}

export async function clearAuth(): Promise<void> {
  ensureStorageChangeListener();
  await browser.storage.local.remove([TOKEN_STORAGE_KEY, USER_STORAGE_KEY]);
  tokenVersion++;
  cachedToken = null;
}

export async function authHeaders(): Promise<Record<string, string>> {
  const token = await readToken();
  return token ? { Authorization: \`Bearer \${token}\` } : {};
}

/** Coalesce concurrent refresh calls (avoids double-refresh on rotating backends). */
let refreshInFlight: Promise<AuthState> | null = null;

async function refreshAuthOnce(): Promise<AuthState> {
  const { token, user } = await readStorage();
  if (!token) return { status: 'anonymous' };

  const response = await fetch(\`\${API_BASE_URL}/api/auth/refresh\`, {
    method: 'POST',
    headers: { Authorization: \`Bearer \${token}\` },
  });

  if (!response.ok) {
    await clearAuth();
    return { status: 'expired', token, user };
  }

  const data = (await response.json()) as { token: string; user?: unknown };
  await setAuthToken(data.token, data.user ?? user);
  return { status: 'authenticated', token: data.token, user: data.user ?? user };
}

export async function refreshAuth(): Promise<AuthState> {
  if (refreshInFlight) {
    return refreshInFlight;
  }
  refreshInFlight = refreshAuthOnce().finally(() => {
    refreshInFlight = null;
  });
  return refreshInFlight;
}

export async function logout(): Promise<void> {
  const headers = await authHeaders();
  try {
    await fetch(\`\${API_BASE_URL}/api/auth/logout\`, {
      method: 'POST',
      headers,
    });
  } catch {
    // best-effort
  }
  await clearAuth();
}
`,
  };
}
