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

export type RefreshTokenResult =
  | { status: 'refreshed'; token: string; user?: unknown }
  | { status: 'superseded'; state: AuthState }
  | { status: 'expired'; state: AuthState };

type RefreshAttempt = {
  state: AuthState;
  superseded: boolean;
};

let authGeneration = 0;
let lastRefreshedFromToken: string | null = null;
let lastRefreshedToToken: string | null = null;
let lastRefreshedUser: unknown = undefined;

/** Coalesce concurrent refresh calls (avoids double-refresh on rotating backends). */
let refreshInFlight: Promise<RefreshAttempt> | null = null;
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

async function writeAuthToken(token: string, user?: unknown): Promise<void> {
  authGeneration += 1;
  refreshInFlight = null;
  refreshInFlightToken = null;
  refreshInFlightGeneration = -1;
  await browser.storage.local.set({
    [TOKEN_STORAGE_KEY]: token,
    ...(user !== undefined ? { [USER_STORAGE_KEY]: user } : {}),
  });
}

export async function setAuthToken(token: string, user?: unknown): Promise<void> {
  lastRefreshedFromToken = null;
  lastRefreshedToToken = null;
  lastRefreshedUser = undefined;
  await writeAuthToken(token, user);
}

export async function clearAuth(): Promise<void> {
  authGeneration += 1;
  refreshInFlight = null;
  refreshInFlightToken = null;
  refreshInFlightGeneration = -1;
  lastRefreshedFromToken = null;
  lastRefreshedToToken = null;
  lastRefreshedUser = undefined;
  await browser.storage.local.remove([TOKEN_STORAGE_KEY, USER_STORAGE_KEY]);
}

export async function clearAuthIfToken(expectedToken: string): Promise<boolean> {
  const generation = authGeneration;
  if ((await readToken()) !== expectedToken || generation !== authGeneration) {
    return false;
  }
  await clearAuth();
  return true;
}

export async function authHeaders(): Promise<Record<string, string>> {
  const token = await readToken();
  return token ? { Authorization: \`Bearer \${token}\` } : {};
}

async function refreshAuthOnce(
  token: string,
  user: unknown,
  generation: number,
): Promise<RefreshAttempt> {
  const response = await fetch(\`\${API_BASE_URL}/api/auth/refresh\`, {
    method: 'POST',
    headers: { Authorization: \`Bearer \${token}\` },
  });

  if ((await readToken()) !== token || generation !== authGeneration) {
    return { state: await getAuthState(), superseded: true };
  }

  if (!response.ok) {
    await clearAuth();
    return { state: { status: 'expired', token, user }, superseded: false };
  }

  const data = (await response.json()) as { token: string; user?: unknown };
  if ((await readToken()) !== token || generation !== authGeneration) {
    return { state: await getAuthState(), superseded: true };
  }

  const nextUser = data.user ?? user;
  const writeGen = authGeneration + 1;
  await writeAuthToken(data.token, nextUser);
  if (authGeneration !== writeGen || (await readToken()) !== data.token) {
    return { state: await getAuthState(), superseded: true };
  }
  lastRefreshedFromToken = token;
  lastRefreshedToToken = data.token;
  lastRefreshedUser = nextUser;
  return {
    state: { status: 'authenticated', token: data.token, user: nextUser },
    superseded: false,
  };
}

function startOrJoinRefresh(
  token: string,
  user: unknown,
  generation: number,
): Promise<RefreshAttempt> {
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

export async function refreshAuth(): Promise<AuthState> {
  const generation = authGeneration;
  const { token, user } = await readStorage();
  if (generation !== authGeneration) return getAuthState();
  if (!token) return { status: 'anonymous' };
  const attempt = await startOrJoinRefresh(token, user, generation);
  return attempt.state;
}

export async function refreshAuthForToken(expectedToken: string): Promise<RefreshTokenResult> {
  const generation = authGeneration;
  const { token, user } = await readStorage();
  if (generation !== authGeneration) {
    const current = await getAuthState();
    if (
      current.status === 'authenticated' &&
      lastRefreshedFromToken === expectedToken &&
      lastRefreshedToToken === current.token
    ) {
      return { status: 'refreshed', token: current.token, user: lastRefreshedUser ?? current.user };
    }
    return { status: 'superseded', state: current };
  }
  if (!token) {
    return { status: 'superseded', state: { status: 'anonymous' } };
  }
  if (token !== expectedToken) {
    if (lastRefreshedFromToken === expectedToken && lastRefreshedToToken === token) {
      return { status: 'refreshed', token, user: lastRefreshedUser ?? user };
    }
    return { status: 'superseded', state: { status: 'authenticated', token, user } };
  }
  const attempt = await startOrJoinRefresh(token, user, generation);
  if (attempt.superseded) {
    return { status: 'superseded', state: attempt.state };
  }
  if (attempt.state.status !== 'authenticated') {
    return { status: 'expired', state: attempt.state };
  }
  return { status: 'refreshed', token: attempt.state.token, user: attempt.state.user };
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
