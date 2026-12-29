// ── Frontend Auth Helpers Generator ──
// Generates auth utilities from auth adapter config:
// login/logout, session hooks, route guards, tenant context, user identity hooks.

export type AuthTransport = 'session' | 'bearer';

export interface AuthHelperConfig {
  /** Auth provider type */
  provider: string;
  /** Credential transport — session (cookie + CSRF) or bearer (localStorage JWT) */
  transport?: AuthTransport;
  /** Prefix for default session endpoints, e.g. https://api.example.com */
  baseUrl?: string;
  /** Token storage key (bearer transport only) */
  tokenKey?: string;
  /** Login endpoint (session transport appends the encoded provider id) */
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

export function getStoredToken(): string | null {
  if (typeof window === "undefined") return null;
  return localStorage.getItem(TOKEN_KEY);
}

export function setStoredToken(token: string): void {
  if (typeof window === "undefined") return;
  localStorage.setItem(TOKEN_KEY, token);
}

export function clearStoredToken(): void {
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
  const base = (config?.baseUrl ?? '').replace(/\/+$/, '');
  const sessionUrl = config?.sessionEndpoint ?? `${base}/auth/session`;
  const logoutUrl = config?.logoutEndpoint ?? `${base}/auth/logout`;
  const providersUrl = config?.providersEndpoint ?? `${base}/auth/providers`;
  const loginUrl = (config?.loginEndpoint ?? `${base}/auth/login`).replace(/\/+$/, '');

  return `export async function fetchProviders(): Promise<AuthProviderInfo[]> {
  const response = await fetch(${JSON.stringify(providersUrl)}, { credentials: "include" });
  if (!response.ok) {
    throw new Error("Failed to load auth providers");
  }
  const data = await response.json() as { providers?: AuthProviderInfo[] };
  return data.providers ?? [];
}

export function startLogin(providerId: string, returnTo?: string): void {
  if (typeof window === "undefined") return;
  const params = new URLSearchParams();
  if (returnTo) params.set("returnTo", returnTo);
  const qs = params.toString();
  const url = ${JSON.stringify(loginUrl)} + "/" + encodeURIComponent(providerId);
  invalidateSessionReads();
  window.location.assign(qs ? url + "?" + qs : url);
}

let inFlightSessionLoad: Promise<AuthUser | null> | null = null;
let sessionGeneration = 0;

function invalidateSessionReads(): number {
  inFlightSessionLoad = null;
  return ++sessionGeneration;
}

// Only an explicit anonymous response confirms that the session is gone.
async function readSession(generation: number): Promise<AuthUser | null | undefined> {
  const response = await fetch(${JSON.stringify(sessionUrl)}, { credentials: "include" });
  if (!response.ok) return undefined;
  const data = await response.json() as SessionResponse;
  if (generation !== sessionGeneration) return undefined;
  if (data.authenticated === false) {
    setCsrfToken(null);
    return null;
  }
  if (data.authenticated !== true || !data.user) return undefined;
  setCsrfToken(data.csrfToken ?? null);
  return data.user;
}

export async function loadSession(): Promise<AuthUser | null> {
  if (inFlightSessionLoad) return inFlightSessionLoad;
  const generation = sessionGeneration;
  const run = readSession(generation).then((user) => {
    if (generation !== sessionGeneration) return null;
    if (user === undefined) setCsrfToken(null);
    return user ?? null;
  }).finally(() => {
    if (inFlightSessionLoad === run) inFlightSessionLoad = null;
  });
  inFlightSessionLoad = run;
  return run;
}

export async function login(credentials: LoginCredentials): Promise<AuthUser> {
  if (credentials.provider) {
    startLogin(credentials.provider);
    throw new Error("Redirecting to login provider");
  }
  throw new Error("Session transport requires a provider id for login");
}

export async function logout(): Promise<void> {
  invalidateSessionReads();
  const response = await fetch(${JSON.stringify(logoutUrl)}, {
    method: "POST",
    credentials: "include",
    headers: { ...csrfHeaders("POST") },
  });
  if (!response.ok || response.redirected) {
    throw new Error(\`Logout failed (HTTP \${response.status})\`);
  }
  const data: { loggedOut?: boolean; providerLogoutUrl?: string } | null = response.status === 204
    ? { loggedOut: true }
    : await response.json().catch(() => null);
  if (data?.loggedOut !== true) throw new Error("Logout failed");
  // A refresh may also have started while the POST was pending.
  invalidateSessionReads();
  setCsrfToken(null);
  if (data.providerLogoutUrl && typeof window !== "undefined") {
    window.location.assign(data.providerLogoutUrl);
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

  return `export async function login(credentials: LoginCredentials): Promise<AuthUser> {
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
  setStoredToken(data.token);
  return data.user;
}

export async function logout(): Promise<void> {
  const token = getStoredToken();
  if (token) {
    await fetch("${logoutUrl}", {
      method: "POST",
      headers: { Authorization: \`Bearer \${token}\` },
    }).catch(() => {});
  }
  clearStoredToken();
}

export async function refreshSession(): Promise<AuthUser | null> {
  const token = getStoredToken();
  if (!token) return null;
  const response = await fetch("${refreshUrl}", {
    method: "POST",
    headers: { Authorization: \`Bearer \${token}\` },
  });
  if (!response.ok) {
    clearStoredToken();
    return null;
  }
  const data = await response.json() as { token: string; user: AuthUser };
  setStoredToken(data.token);
  return data.user;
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
      ? `    const generation = sessionGeneration;
    loadSession()
      .then((user) => {
        if (cancelled || generation !== sessionGeneration) return;
        setState({
          user,
          isAuthenticated: !!user,
          isLoading: false,
          error: null,
        });
      })`
      : `    const token = getStoredToken();
    if (!token || isTokenExpired(token)) {
      setState({ user: null, isAuthenticated: false, isLoading: false, error: null });
      return;
    }
    refreshSession()
      .then((user) => {
        if (cancelled) return;
        setState({
          user,
          isAuthenticated: !!user,
          isLoading: false,
          error: null,
        });
      })`;

  const logoutAction =
    transport === 'session'
      ? `    try {
      await logout();
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      // Probe after the POST, bypassing any session load started before logout.
      const generation = invalidateSessionReads();
      const user = await readSession(generation).catch(() => undefined);
      if (generation !== sessionGeneration) throw error;
      invalidateSessionReads();
      setState((s) => user === undefined
        ? { ...s, isLoading: false, error }
        : { user, isAuthenticated: !!user, isLoading: false, error });
      throw error;
    }`
      : '    await logout();';

  const refreshAction =
    transport === 'session'
      ? `    const generation = sessionGeneration;
    const user = await refreshSession();
    if (generation !== sessionGeneration) return;`
      : '    const user = await refreshSession();';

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
      .catch((err) => {
        if (cancelled${transport === 'session' ? ' || generation !== sessionGeneration' : ''}) return;
        setState({
          user: null,
          isAuthenticated: false,
          isLoading: false,
          error: err instanceof Error ? err : new Error(String(err)),
        });
      });
    return () => { cancelled = true; };
  }, [enabled]);

  const handleLogin = useCallback(async (credentials: LoginCredentials) => {
    setState((s) => ({ ...s, isLoading: true, error: null }));
    try {
      const user = await login(credentials);
      setState({ user, isAuthenticated: true, isLoading: false, error: null });
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      setState((s) => ({ ...s, isLoading: false, error }));
      throw error;
    }
  }, []);

  const handleLogout = useCallback(async () => {
${logoutAction}
    setState({ user: null, isAuthenticated: false, isLoading: false, error: null });
  }, []);

  const handleRefreshSession = useCallback(async () => {
${refreshAction}
    setState({
      user,
      isAuthenticated: !!user,
      isLoading: false,
      error: null,
    });
  }, []);

  return useMemo(
    () => ({
      ...state,
      login: handleLogin,
      logout: handleLogout,
      refreshSession: handleRefreshSession,
      getToken: getStoredToken,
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
