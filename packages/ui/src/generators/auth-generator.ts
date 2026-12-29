// ── Frontend Auth Helpers Generator ──
// Generates auth utilities from auth adapter config:
// login/logout, session hooks, route guards, tenant context, user identity hooks.

export type AuthTransport = 'session' | 'bearer';

export interface AuthHelperConfig {
  /** Auth provider type */
  provider: string;
  /** Credential transport — session (cookie + CSRF) or bearer (localStorage JWT) */
  transport?: AuthTransport;
  /** Token storage key (bearer transport only) */
  tokenKey?: string;
  /** Login endpoint (bearer transport) */
  loginEndpoint?: string;
  /** Logout endpoint */
  logoutEndpoint?: string;
  /** Session refresh endpoint (bearer transport) */
  refreshEndpoint?: string;
  /** Session state endpoint (session transport) */
  sessionEndpoint?: string;
  /** Provider discovery endpoint (session transport) */
  providersEndpoint?: string;
  /** Include tenant context provider */
  multiTenant?: boolean;
}

let transportWarningEmitted = false;

/** Reset deprecation warning state — for tests only. */
export function __resetTransportWarningForTests(): void {
  transportWarningEmitted = false;
}

function resolveTransport(config?: AuthHelperConfig): AuthTransport {
  if (config?.transport) {
    return config.transport;
  }
  if (!transportWarningEmitted) {
    transportWarningEmitted = true;
    console.warn(
      '[@plumbus/ui] Auth transport omitted; defaulting to bearer (deprecated). Bearer keeps the token in localStorage, where any XSS in the app can read and replay it. Pass transport: "session" (HttpOnly cookie via @plumbus/auth) or transport: "bearer" explicitly.',
    );
  }
  return 'bearer';
}

// ── Auth Types Generator ──

/** Generate TypeScript types for auth state */
export function generateAuthTypes(transport: AuthTransport = 'bearer'): string {
  const providerInfo =
    transport === 'session'
      ? `
export interface AuthProviderInfo {
  id: string;
  label: string;
  loginUrl: string;
  available: boolean;
}

export interface SessionResponse {
  authenticated: boolean;
  user?: AuthUser;
  csrfToken?: string;
  expiresAt?: string;
}`
      : '';

  return `export interface AuthUser {
  userId: string;
  roles: string[];
  scopes: string[];
  tenantId?: string;
  provider: string;
  sessionId?: string;
  providerId?: string;
  authenticatedAt?: string;
}

export interface AuthState {
  user: AuthUser | null;
  isAuthenticated: boolean;
  isLoading: boolean;
  error: Error | null;
}

export interface AuthActions {
  login(credentials: LoginCredentials): Promise<void>;
  logout(): Promise<void>;
  refreshSession(): Promise<void>;
  getToken(): string | null;
}

export interface LoginCredentials {
  email?: string;
  password?: string;
  token?: string;
  provider?: string;
}

export interface AuthConfig {
  loginEndpoint: string;
  logoutEndpoint: string;
  refreshEndpoint: string;
  tokenKey: string;
}${providerInfo}`;
}

// ── Token Management (bearer) ──

/** Generate token storage utilities for bearer transport */
export function generateTokenUtils(config?: AuthHelperConfig): string {
  const key = config?.tokenKey ?? 'plumbus_auth_token';

  return `// Bearer transport keeps the token in localStorage: any script running on this origin
// (including an XSS) can read and replay it until it expires. Prefer the session transport
// (HttpOnly cookie via @plumbus/auth) for browser apps: plumbus ui generate --auth-transport session
const TOKEN_KEY = "${key}";
let authGeneration = 0;
let onAuthTokenMutation: (() => void) | null = null;

export function getStoredToken(): string | null {
  if (typeof window === "undefined") return null;
  return localStorage.getItem(TOKEN_KEY);
}

export function setStoredToken(token: string): void {
  authGeneration += 1;
  onAuthTokenMutation?.();
  if (typeof window === "undefined") return;
  localStorage.setItem(TOKEN_KEY, token);
}

export function clearStoredToken(): void {
  authGeneration += 1;
  onAuthTokenMutation?.();
  if (typeof window === "undefined") return;
  localStorage.removeItem(TOKEN_KEY);
}

export function parseJwtPayload(token: string): Record<string, unknown> | null {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const payload = parts[1];
    if (!payload) return null;
    const decoded = atob(payload.replace(/-/g, "+").replace(/_/g, "/"));
    return JSON.parse(decoded) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function isTokenExpired(token: string): boolean {
  const payload = parseJwtPayload(token);
  if (!payload || typeof payload.exp !== "number") return true;
  return payload.exp * 1000 < Date.now();
}`;
}

// ── CSRF + session helpers (session transport) ──

/** Map auth callback error codes (§15.4) to user-facing copy for generated login surfaces. */
export function generateAuthErrorMessages(): string {
  return `export const AUTH_ERROR_MESSAGES: Record<string, string> = {
  login_failed: "Sign-in failed. Please try again.",
  login_cancelled: "Sign-in was cancelled.",
  provider_unavailable: "The sign-in provider is temporarily unavailable.",
};

export function authErrorMessage(code: string | null | undefined): string | null {
  if (!code) return null;
  return AUTH_ERROR_MESSAGES[code] ?? "Sign-in failed. Please try again.";
}`;
}

/** Generate in-memory CSRF utilities for session transport */
export function generateCsrfUtils(): string {
  return `let csrfToken: string | null = null;

export function setCsrfToken(token: string | null): void {
  csrfToken = token;
}

export function getCsrfToken(): string | null {
  return csrfToken;
}

const UNSAFE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export function csrfHeaders(method: string): Record<string, string> {
  if (!csrfToken || !UNSAFE_METHODS.has(method.toUpperCase())) return {};
  return { "X-CSRF-Token": csrfToken };
}`;
}

/** Generate session transport auth functions */
export function generateSessionAuthFunctions(config?: AuthHelperConfig): string {
  const sessionUrl = config?.sessionEndpoint ?? '/auth/session';
  const logoutUrl = config?.logoutEndpoint ?? '/auth/logout';
  const providersUrl = config?.providersEndpoint ?? '/auth/providers';

  return `let sessionAuthGeneration = 0;
let inFlightSessionLoad: Promise<AuthUser | null> | null = null;
let inFlightSessionLoadGeneration = -1;

export async function fetchProviders(): Promise<AuthProviderInfo[]> {
  const response = await fetch("${providersUrl}", { credentials: "include" });
  if (!response.ok) {
    throw new Error("Failed to load auth providers");
  }
  const data = await response.json() as { providers?: AuthProviderInfo[] };
  return data.providers ?? [];
}

export function startLogin(providerId: string, returnTo?: string): void {
  sessionAuthGeneration += 1;
  inFlightSessionLoad = null;
  inFlightSessionLoadGeneration = -1;
  setCsrfToken(null);
  if (typeof window === "undefined") return;
  const params = new URLSearchParams();
  if (returnTo) params.set("returnTo", returnTo);
  const qs = params.toString();
  const url = qs ? \`/auth/login/\${encodeURIComponent(providerId)}?\${qs}\` : \`/auth/login/\${encodeURIComponent(providerId)}\`;
  window.location.assign(url);
}

export async function loadSession(): Promise<AuthUser | null> {
  if (inFlightSessionLoad && inFlightSessionLoadGeneration === sessionAuthGeneration) {
    return inFlightSessionLoad;
  }
  const generation = sessionAuthGeneration;
  const run = (async () => {
    const response = await fetch("${sessionUrl}", { credentials: "include" });
    if (generation !== sessionAuthGeneration) {
      return null;
    }
    if (!response.ok) {
      setCsrfToken(null);
      return null;
    }
    const data = await response.json() as SessionResponse;
    if (generation !== sessionAuthGeneration) {
      return null;
    }
    if (!data.authenticated || !data.user) {
      setCsrfToken(null);
      return null;
    }
    setCsrfToken(data.csrfToken ?? null);
    return data.user;
  })().finally(() => {
    if (inFlightSessionLoad === run) {
      inFlightSessionLoad = null;
      inFlightSessionLoadGeneration = -1;
    }
  });
  inFlightSessionLoad = run;
  inFlightSessionLoadGeneration = generation;
  return run;
}

export async function login(credentials: LoginCredentials): Promise<AuthUser> {
  sessionAuthGeneration += 1;
  inFlightSessionLoad = null;
  inFlightSessionLoadGeneration = -1;
  if (credentials.provider) {
    startLogin(credentials.provider);
    throw new Error("Redirecting to login provider");
  }
  throw new Error("Session transport requires a provider id for login");
}

export async function logout(): Promise<void> {
  const headers = { ...csrfHeaders("POST") };
  sessionAuthGeneration += 1;
  inFlightSessionLoad = null;
  inFlightSessionLoadGeneration = -1;
  setCsrfToken(null);
  const response = await fetch("${logoutUrl}", {
    method: "POST",
    credentials: "include",
    headers,
  }).catch(() => undefined);
  if (response?.ok) {
    const data = await response.json().catch(() => ({})) as { providerLogoutUrl?: string };
    if (data.providerLogoutUrl && typeof window !== "undefined") {
      window.location.assign(data.providerLogoutUrl);
    }
  }
}

export async function refreshSession(): Promise<AuthUser | null> {
  return loadSession();
}

export function getStoredToken(): string | null {
  return null;
}

export function getAuthHeaders(method = "GET"): Record<string, string> {
  return csrfHeaders(method);
}`;
}

// ── Login/Logout Functions (bearer) ──

/** Generate login/logout functions for bearer transport */
export function generateBearerAuthFunctions(config?: AuthHelperConfig): string {
  const loginUrl = config?.loginEndpoint ?? '/api/auth/login';
  const logoutUrl = config?.logoutEndpoint ?? '/api/auth/logout';
  const refreshUrl = config?.refreshEndpoint ?? '/api/auth/refresh';

  return `let inFlightRefresh: Promise<{ user: AuthUser | null; stale: boolean; generation: number }> | null = null;
let inFlightRefreshToken: string | null = null;
let inFlightRefreshGeneration = -1;

function resetInFlightRefresh(): void {
  inFlightRefresh = null;
  inFlightRefreshToken = null;
  inFlightRefreshGeneration = -1;
}

onAuthTokenMutation = resetInFlightRefresh;

async function runLogin(
  credentials: LoginCredentials,
): Promise<{ user: AuthUser; stale: boolean; generation: number }> {
  authGeneration += 1;
  resetInFlightRefresh();
  const generation = authGeneration;
  const response = await fetch("${loginUrl}", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(credentials),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.message ?? "Login failed");
  }
  const data = await response.json() as { token: string; user: AuthUser };
  if (generation !== authGeneration) {
    return { user: data.user, stale: true, generation: authGeneration };
  }
  setStoredToken(data.token);
  return { user: data.user, stale: false, generation: authGeneration };
}

export async function login(credentials: LoginCredentials): Promise<AuthUser> {
  const result = await runLogin(credentials);
  return result.user;
}

export async function logout(): Promise<void> {
  const token = getStoredToken();
  clearStoredToken();
  if (token) {
    await fetch("${logoutUrl}", {
      method: "POST",
      headers: { Authorization: \`Bearer \${token}\` },
    }).catch(() => {});
  }
}

async function runRefreshSession(): Promise<{
  user: AuthUser | null;
  stale: boolean;
  generation: number;
}> {
  const startedToken = getStoredToken();
  if (!startedToken) {
    return { user: null, stale: false, generation: authGeneration };
  }
  if (
    inFlightRefresh &&
    inFlightRefreshToken === startedToken &&
    inFlightRefreshGeneration === authGeneration
  ) {
    return inFlightRefresh;
  }
  const generation = authGeneration;
  const run = (async () => {
    const response = await fetch("${refreshUrl}", {
      method: "POST",
      headers: { Authorization: \`Bearer \${startedToken}\` },
    });
    if (generation !== authGeneration || getStoredToken() !== startedToken) {
      return { user: null, stale: true, generation: authGeneration };
    }
    if (!response.ok) {
      clearStoredToken();
      return { user: null, stale: false, generation: authGeneration };
    }
    const data = await response.json() as { token: string; user: AuthUser };
    if (generation !== authGeneration || getStoredToken() !== startedToken) {
      return { user: null, stale: true, generation: authGeneration };
    }
    setStoredToken(data.token);
    return { user: data.user, stale: false, generation: authGeneration };
  })().finally(() => {
    if (inFlightRefresh === run) {
      resetInFlightRefresh();
    }
  });
  inFlightRefresh = run;
  inFlightRefreshToken = startedToken;
  inFlightRefreshGeneration = generation;
  return run;
}

export async function refreshSession(): Promise<AuthUser | null> {
  const result = await runRefreshSession();
  return result.user;
}

export function getAuthHeaders(): Record<string, string> {
  const token = getStoredToken();
  return token ? { Authorization: \`Bearer \${token}\` } : {};
}`;
}

/** Generate login/logout functions for the selected transport */
export function generateAuthFunctions(config?: AuthHelperConfig): string {
  const transport = resolveTransport(config);
  return transport === 'session'
    ? generateSessionAuthFunctions(config)
    : generateBearerAuthFunctions(config);
}

// ── React Hooks ──

/** Generate useAuth React hook */
export function generateUseAuthHook(transport: AuthTransport = 'bearer'): string {
  const mountEffect =
    transport === 'session'
      ? `    const generation = sessionAuthGeneration;
    loadSession()
      .then((user) => {
        if (cancelled || generation !== sessionAuthGeneration) return;
        setState({
          user,
          isAuthenticated: !!user,
          isLoading: false,
          error: null,
        });
      })
      .catch((err) => {
        if (cancelled || generation !== sessionAuthGeneration) return;
        setState({
          user: null,
          isAuthenticated: false,
          isLoading: false,
          error: err instanceof Error ? err : new Error(String(err)),
        });
      });`
      : `    const token = getStoredToken();
    if (!token || isTokenExpired(token)) {
      setState({ user: null, isAuthenticated: false, isLoading: false, error: null });
      return;
    }
    const startGeneration = authGeneration;
    runRefreshSession()
      .then((result) => {
        if (cancelled || result.stale || result.generation !== authGeneration) return;
        setState({
          user: result.user,
          isAuthenticated: !!result.user,
          isLoading: false,
          error: null,
        });
      })
      .catch((err) => {
        if (cancelled || startGeneration !== authGeneration) return;
        setState({
          user: null,
          isAuthenticated: false,
          isLoading: false,
          error: err instanceof Error ? err : new Error(String(err)),
        });
      });`;

  const handleLoginBody =
    transport === 'session'
      ? `    setState((s) => ({ ...s, isLoading: true, error: null }));
    try {
      const user = await login(credentials);
      setState({ user, isAuthenticated: true, isLoading: false, error: null });
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      setState((s) => ({ ...s, isLoading: false, error }));
      throw error;
    }`
      : `    const startGeneration = authGeneration;
    setState((s) => ({ ...s, isLoading: true, error: null }));
    try {
      const result = await runLogin(credentials);
      if (result.stale || result.generation !== authGeneration) return;
      setState({ user: result.user, isAuthenticated: true, isLoading: false, error: null });
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      if (authGeneration === startGeneration + 1) {
        setState((s) => ({ ...s, isLoading: false, error }));
      }
      throw error;
    }`;

  const handleLogoutBody =
    transport === 'session'
      ? `    const done = logout();
    const generation = sessionAuthGeneration;
    setState({ user: null, isAuthenticated: false, isLoading: false, error: null });
    await done;
    if (generation !== sessionAuthGeneration) return;
    setState({ user: null, isAuthenticated: false, isLoading: false, error: null });`
      : `    const done = logout();
    const generation = authGeneration;
    setState({ user: null, isAuthenticated: false, isLoading: false, error: null });
    await done;
    if (generation !== authGeneration) return;
    setState({ user: null, isAuthenticated: false, isLoading: false, error: null });`;

  const handleRefreshBody =
    transport === 'session'
      ? `    const generation = sessionAuthGeneration;
    const user = await refreshSession();
    if (generation !== sessionAuthGeneration) return;
    setState({
      user,
      isAuthenticated: !!user,
      isLoading: false,
      error: null,
    });`
      : `    const result = await runRefreshSession();
    if (result.stale || result.generation !== authGeneration) return;
    setState({
      user: result.user,
      isAuthenticated: !!result.user,
      isLoading: false,
      error: null,
    });`;

  const getTokenFn = 'getStoredToken';

  return `const AuthContext = createContext<(AuthState & AuthActions) | null>(null);

function useAuthState(enabled = true): AuthState & AuthActions {
  const [state, setState] = useState<AuthState>({
    user: null,
    isAuthenticated: false,
    isLoading: enabled,
    error: null,
  });

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
${mountEffect}
    return () => { cancelled = true; };
  }, [enabled]);

  const handleLogin = useCallback(async (credentials: LoginCredentials) => {
${handleLoginBody}
  }, []);

  const handleLogout = useCallback(async () => {
${handleLogoutBody}
  }, []);

  const handleRefreshSession = useCallback(async () => {
${handleRefreshBody}
  }, []);

  return useMemo(
    () => ({
      ...state,
      login: handleLogin,
      logout: handleLogout,
      refreshSession: handleRefreshSession,
      getToken: ${getTokenFn},
    }),
    [state, handleLogin, handleLogout, handleRefreshSession],
  );
}

/** Share one auth session state across all descendant \`useAuth()\` / \`RouteGuard\` callers. */
export function AuthProvider({ children }: { children: React.ReactNode }) {
  const auth = useAuthState();
  return React.createElement(AuthContext.Provider, { value: auth }, children);
}

export function useAuth(): AuthState & AuthActions {
  const shared = useContext(AuthContext);
  const standalone = useAuthState(shared === null);
  return shared ?? standalone;
}`;
}

/** Generate useCurrentUser hook */
export function generateUseCurrentUserHook(): string {
  return `export function useCurrentUser() {
  const { user, isAuthenticated, isLoading } = useAuth();
  return { user, isAuthenticated, isLoading };
}`;
}

// ── Route Guard ──

/** Generate route guard component code */
export function generateRouteGuard(): string {
  return `export interface RouteGuardProps {
  children: React.ReactNode;
  roles?: string[];
  scopes?: string[];
  fallback?: React.ReactNode;
  redirectTo?: string;
}

export function RouteGuard({ children, roles, scopes, fallback, redirectTo }: RouteGuardProps) {
  const { user, isAuthenticated, isLoading } = useAuth();

  if (isLoading) return fallback ?? null;

  if (!isAuthenticated) {
    if (redirectTo && typeof window !== "undefined") {
      window.location.href = redirectTo;
      return null;
    }
    return fallback ?? null;
  }

  if (roles && roles.length > 0 && user) {
    const hasRole = roles.some((r) => user.roles.includes(r));
    if (!hasRole) return fallback ?? null;
  }

  if (scopes && scopes.length > 0 && user) {
    const hasScope = scopes.some((s) => user.scopes.includes(s));
    if (!hasScope) return fallback ?? null;
  }

  return children;
}`;
}

// ── Tenant Context ──

/** Generate tenant context provider */
export function generateTenantContext(): string {
  return `export interface TenantContextValue {
  tenantId: string | null;
  setTenantId(id: string): void;
}

export function useTenant(): TenantContextValue {
  const { user } = useAuth();
  const [tenantId, setTenantId] = useState<string | null>(user?.tenantId ?? null);

  useEffect(() => {
    if (user?.tenantId) setTenantId(user.tenantId);
  }, [user?.tenantId]);

  return { tenantId, setTenantId };
}`;
}

// ── Full Auth Module Generator ──

/** Generate a complete auth helpers module */
export function generateAuthModule(config?: AuthHelperConfig): string {
  const transport = resolveTransport(config);
  const lines: string[] = [
    '// Auto-generated by @plumbus/ui — do not edit',
    '// eslint-disable-next-line @typescript-eslint/no-unused-vars',
    'import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";',
    '',
    generateAuthTypes(transport),
    '',
  ];

  if (transport === 'session') {
    lines.push(generateAuthErrorMessages());
    lines.push('');
    lines.push(generateCsrfUtils());
    lines.push('');
    lines.push(generateSessionAuthFunctions(config));
  } else {
    lines.push(generateTokenUtils(config));
    lines.push('');
    lines.push(generateBearerAuthFunctions(config));
  }

  lines.push('');
  lines.push(generateUseAuthHook(transport));
  lines.push('');
  lines.push(generateUseCurrentUserHook());
  lines.push('');
  lines.push(generateRouteGuard());
  lines.push('');

  if (config?.multiTenant) {
    lines.push(generateTenantContext());
    lines.push('');
  }

  return lines.join('\n');
}
