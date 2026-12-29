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

let authGeneration = 0;

/** Coalesce concurrent refresh calls (avoids double-refresh on rotating backends). */
let refreshInFlight: Promise<AuthState> | null = null;
let refreshInFlightToken: string | null = null;
let refreshInFlightGeneration = -1;

async function readToken(): Promise<string | null> {
  const data = await browser.storage.local.get([TOKEN_STORAGE_KEY]);
  const raw = data[TOKEN_STORAGE_KEY];
  return typeof raw === 'string' && raw.length > 0 ? raw : null;
}

async function readStorage(): Promise<{ token?: string; user?: unknown }> {
  const data = await browser.storage.local.get([TOKEN_STORAGE_KEY, USER_STORAGE_KEY]);
  const rawToken = data[TOKEN_STORAGE_KEY];
  const token = typeof rawToken === 'string' && rawToken.length > 0 ? rawToken : undefined;
  const user = data[USER_STORAGE_KEY];
  return { token, user };
}

export async function getAuthState(): Promise<AuthState> {
  const { token, user } = await readStorage();
  if (!token) return { status: 'anonymous' };
  return { status: 'authenticated', token, user };
}

export async function setAuthToken(token: string, user?: unknown): Promise<void> {
  authGeneration += 1;
  refreshInFlight = null;
  refreshInFlightToken = null;
  refreshInFlightGeneration = -1;
  await browser.storage.local.set({
    [TOKEN_STORAGE_KEY]: token,
    ...(user !== undefined ? { [USER_STORAGE_KEY]: user } : {}),
  });
}

export async function clearAuth(): Promise<void> {
  authGeneration += 1;
  refreshInFlight = null;
  refreshInFlightToken = null;
  refreshInFlightGeneration = -1;
  await browser.storage.local.remove([TOKEN_STORAGE_KEY, USER_STORAGE_KEY]);
}

export async function authHeaders(): Promise<Record<string, string>> {
  const token = await readToken();
  return token ? { Authorization: \`Bearer \${token}\` } : {};
}

async function refreshAuthOnce(
  token: string,
  user: unknown,
  generation: number,
): Promise<AuthState> {
  const response = await fetch(\`\${API_BASE_URL}/api/auth/refresh\`, {
    method: 'POST',
    headers: { Authorization: \`Bearer \${token}\` },
  });

  if ((await readToken()) !== token || generation !== authGeneration) {
    return getAuthState();
  }

  if (!response.ok) {
    await clearAuth();
    return { status: 'expired', token, user };
  }

  const data = (await response.json()) as { token: string; user?: unknown };
  if ((await readToken()) !== token || generation !== authGeneration) {
    return getAuthState();
  }

  await setAuthToken(data.token, data.user ?? user);
  return { status: 'authenticated', token: data.token, user: data.user ?? user };
}

export async function refreshAuth(): Promise<AuthState> {
  const generation = authGeneration;
  const { token, user } = await readStorage();
  if (generation !== authGeneration) return getAuthState();
  if (!token) return { status: 'anonymous' };
  if (
    refreshInFlight &&
    refreshInFlightToken === token &&
    refreshInFlightGeneration === authGeneration
  ) {
    return refreshInFlight;
  }
  const run = refreshAuthOnce(token, user, generation).finally(() => {
    if (refreshInFlight === run) {
      refreshInFlight = null;
      refreshInFlightToken = null;
      refreshInFlightGeneration = -1;
    }
  });
  refreshInFlight = run;
  refreshInFlightToken = token;
  refreshInFlightGeneration = generation;
  return run;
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
