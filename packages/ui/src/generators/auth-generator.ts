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
let authGeneration = 0;
let credentialGeneration = 0;
let onAuthTokenMutation: (() => void) | null = null;
const credentialChangeListeners = new Set<() => void>();

function notifyCredentialChange(): void {
  for (const listener of credentialChangeListeners) {
    listener();
  }
}

function writeStoredToken(token: string): void {
  authGeneration += 1;
  onAuthTokenMutation?.();
  if (typeof window === "undefined") return;
  localStorage.setItem(TOKEN_KEY, token);
}

function removeStoredToken(): void {
  authGeneration += 1;
  onAuthTokenMutation?.();
  if (typeof window === "undefined") return;
  localStorage.removeItem(TOKEN_KEY);
}

export function getStoredToken(): string | null {
  if (typeof window === "undefined") return null;
  return localStorage.getItem(TOKEN_KEY);
}

export function setStoredToken(token: string): void {
  credentialGeneration += 1;
  writeStoredToken(token);
  notifyCredentialChange();
}

export function clearStoredToken(): void {
  credentialGeneration += 1;
  removeStoredToken();
  notifyCredentialChange();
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

  return `const sessionEndpointUrl = ${JSON.stringify(sessionUrl)};
let sessionAuthGeneration = 0;
let pendingLogoutCount = 0;
let sessionLogoutCount = 0;
let inFlightSessionLoad: Promise<{
  user: AuthUser | null;
  stale: boolean;
  generation: number;
}> | null = null;
let inFlightSessionLoadGeneration = -1;

export async function fetchProviders(): Promise<AuthProviderInfo[]> {
  const response = await fetch(${JSON.stringify(providersUrl)}, { credentials: "include" });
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
  const url = ${JSON.stringify(loginUrl)} + "/" + encodeURIComponent(providerId);
  window.location.assign(qs ? url + "?" + qs : url);
}

async function runLoadSession(): Promise<{
  user: AuthUser | null;
  stale: boolean;
  generation: number;
}> {
  if (pendingLogoutCount > 0) {
    return { user: null, stale: false, generation: sessionAuthGeneration };
  }
  if (inFlightSessionLoad && inFlightSessionLoadGeneration === sessionAuthGeneration) {
    return inFlightSessionLoad;
  }
  const generation = sessionAuthGeneration;
  const run = (async () => {
    const response = await fetch(sessionEndpointUrl, { credentials: "include" });
    if (pendingLogoutCount > 0 || generation !== sessionAuthGeneration) {
      return { user: null, stale: true, generation: sessionAuthGeneration };
    }
    if (!response.ok) {
      setCsrfToken(null);
      return { user: null, stale: false, generation: sessionAuthGeneration };
    }
    const data = await response.json() as SessionResponse;
    if (pendingLogoutCount > 0 || generation !== sessionAuthGeneration) {
      return { user: null, stale: true, generation: sessionAuthGeneration };
    }
    if (!data.authenticated || !data.user) {
      setCsrfToken(null);
      return { user: null, stale: false, generation: sessionAuthGeneration };
    }
    setCsrfToken(data.csrfToken ?? null);
    return { user: data.user, stale: false, generation: sessionAuthGeneration };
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

export async function loadSession(): Promise<AuthUser | null> {
  const result = await runLoadSession();
  return result.user;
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
  const token = getCsrfToken();
  const headers = { ...csrfHeaders("POST") };
  setCsrfToken(null);
  pendingLogoutCount += 1;
  sessionLogoutCount += 1;
  const generation = ++sessionAuthGeneration;
  inFlightSessionLoad = null;
  inFlightSessionLoadGeneration = -1;
  try {
    const response = await fetch(${JSON.stringify(logoutUrl)}, {
      method: "POST",
      credentials: "include",
      headers,
    });
    if (!response.ok || response.redirected) {
      throw new Error("Logout failed (HTTP " + response.status + ")");
    }
    const data: { loggedOut?: boolean; providerLogoutUrl?: string } | null =
      response.status === 204 ? { loggedOut: true } : await response.json().catch(() => null);
    if (data?.loggedOut !== true) throw new Error("Logout failed");
    setCsrfToken(null);
    if (data.providerLogoutUrl && typeof window !== "undefined") {
      window.location.assign(data.providerLogoutUrl);
    }
  } catch (error) {
    if (generation === sessionAuthGeneration) setCsrfToken(token);
    throw error;
  } finally {
    pendingLogoutCount -= 1;
    sessionAuthGeneration += 1;
    inFlightSessionLoad = null;
    inFlightSessionLoadGeneration = -1;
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
let inFlightLogin: Promise<{ user: AuthUser; stale: boolean; credentialGeneration: number }> | null = null;
let inFlightLoginCredentialGeneration = -1;

function hasActiveLogin(): boolean {
  return inFlightLogin !== null && inFlightLoginCredentialGeneration === credentialGeneration;
}

function resetInFlightRefresh(): void {
  inFlightRefresh = null;
  inFlightRefreshToken = null;
  inFlightRefreshGeneration = -1;
}

onAuthTokenMutation = resetInFlightRefresh;

async function runLogin(
  credentials: LoginCredentials,
): Promise<{ user: AuthUser; stale: boolean; credentialGeneration: number }> {
  credentialGeneration += 1;
  authGeneration += 1;
  resetInFlightRefresh();
  const loginCredentialGen = credentialGeneration;
  const run = (async () => {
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
    if (loginCredentialGen !== credentialGeneration) {
      return { user: data.user, stale: true, credentialGeneration };
    }
    writeStoredToken(data.token);
    return { user: data.user, stale: false, credentialGeneration };
  })().finally(() => {
    if (inFlightLogin === run) {
      inFlightLogin = null;
      inFlightLoginCredentialGeneration = -1;
    }
  });
  inFlightLogin = run;
  inFlightLoginCredentialGeneration = loginCredentialGen;
  notifyCredentialChange();
  return run;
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
  if (hasActiveLogin()) {
    return { user: null, stale: true, generation: authGeneration };
  }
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
    if (
      hasActiveLogin() ||
      generation !== authGeneration ||
      getStoredToken() !== startedToken
    ) {
      return { user: null, stale: true, generation: authGeneration };
    }
    if (!response.ok) {
      removeStoredToken();
      return { user: null, stale: false, generation: authGeneration };
    }
    const data = await response.json() as { token: string; user: AuthUser };
    if (
      hasActiveLogin() ||
      generation !== authGeneration ||
      getStoredToken() !== startedToken
    ) {
      return { user: null, stale: true, generation: authGeneration };
    }
    writeStoredToken(data.token);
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
  const syncHelper =
    transport === 'session'
      ? `  const syncSessionAuth = useCallback(
    async (
      actionVersion: number,
      options: { isCancelled?: () => boolean; catchErrors?: boolean } = {},
    ) => {
      const isStopped = () =>
        Boolean(options.isCancelled?.()) || actionVersion !== actionVersionRef.current;
      const startLogoutCount = sessionLogoutCount;
      if (pendingLogoutCount > 0) {
        if (!isStopped()) {
          setState({ user: null, isAuthenticated: false, isLoading: false, error: null });
        }
        return;
      }
      for (let attempt = 0; attempt <= 1; attempt += 1) {
        if (isStopped()) return;
        const startGeneration = sessionAuthGeneration;
        try {
          const result = await runLoadSession();
          if (isStopped()) return;
          if (pendingLogoutCount > 0 || startLogoutCount !== sessionLogoutCount) {
            setState({ user: null, isAuthenticated: false, isLoading: false, error: null });
            return;
          }
          if (!result.stale && result.generation === sessionAuthGeneration) {
            setState({
              user: result.user,
              isAuthenticated: !!result.user,
              isLoading: false,
              error: null,
            });
            return;
          }
        } catch (err) {
          if (isStopped()) return;
          if (pendingLogoutCount > 0 || startLogoutCount !== sessionLogoutCount) {
            setState({ user: null, isAuthenticated: false, isLoading: false, error: null });
            return;
          }
          if (startGeneration === sessionAuthGeneration) {
            if (options.catchErrors) {
              setState({
                user: null,
                isAuthenticated: false,
                isLoading: false,
                error: err instanceof Error ? err : new Error(String(err)),
              });
              return;
            }
            throw err;
          }
        }
      }
      if (!isStopped()) {
        if (pendingLogoutCount > 0 || startLogoutCount !== sessionLogoutCount) {
          setState({ user: null, isAuthenticated: false, isLoading: false, error: null });
        } else {
          setState((s) => ({ ...s, isLoading: false }));
        }
      }
    },
    [],
  );`
      : `  const syncBearerAuth = useCallback(
    async (
      actionVersion: number,
      options: { isCancelled?: () => boolean; checkExpired?: boolean; catchErrors?: boolean } = {},
    ) => {
      const isStopped = () =>
        Boolean(options.isCancelled?.()) || actionVersion !== actionVersionRef.current;
      for (let attempt = 0; attempt <= 2; attempt += 1) {
        if (isStopped()) return;
        if (inFlightLogin && inFlightLoginCredentialGeneration === credentialGeneration) {
          const activeLogin = inFlightLogin;
          const loginGen = credentialGeneration;
          let onCredentialChange: (() => void) | null = null;
          try {
            const outcome = await Promise.race([
              activeLogin.then(
                (result) => ({ kind: "settled" as const, result }),
                () => ({ kind: "failed" as const }),
              ),
              new Promise<{ kind: "superseded" }>((resolve) => {
                onCredentialChange = () => {
                  if (credentialGeneration !== loginGen) {
                    resolve({ kind: "superseded" });
                  }
                };
                credentialChangeListeners.add(onCredentialChange);
                if (credentialGeneration !== loginGen) {
                  resolve({ kind: "superseded" });
                }
              }),
            ]);
            if (isStopped()) return;
            if (outcome.kind === "superseded") {
              continue;
            }
            if (
              outcome.kind === "settled" &&
              !outcome.result.stale &&
              outcome.result.credentialGeneration === credentialGeneration
            ) {
              setState({
                user: outcome.result.user,
                isAuthenticated: true,
                isLoading: false,
                error: null,
              });
              return;
            }
          } finally {
            if (onCredentialChange) {
              credentialChangeListeners.delete(onCredentialChange);
            }
          }
        }
        const token = getStoredToken();
        if (!token || (options.checkExpired && isTokenExpired(token))) {
          setState({ user: null, isAuthenticated: false, isLoading: false, error: null });
          return;
        }
        const startGeneration = authGeneration;
        try {
          const result = await runRefreshSession();
          if (isStopped()) return;
          if (!result.stale && result.generation === authGeneration) {
            setState({
              user: result.user,
              isAuthenticated: !!result.user,
              isLoading: false,
              error: null,
            });
            return;
          }
        } catch (err) {
          if (isStopped()) return;
          if (startGeneration === authGeneration && getStoredToken() === token) {
            if (options.catchErrors) {
              setState({
                user: null,
                isAuthenticated: false,
                isLoading: false,
                error: err instanceof Error ? err : new Error(String(err)),
              });
              return;
            }
            throw err;
          }
        }
      }
      if (!isStopped()) {
        const currentToken = getStoredToken();
        if (!currentToken || (options.checkExpired && isTokenExpired(currentToken))) {
          setState({ user: null, isAuthenticated: false, isLoading: false, error: null });
        } else {
          setState((s) => ({ ...s, isLoading: false }));
        }
      }
    },
    [],
  );`;

  const mountEffect =
    transport === 'session'
      ? `    const mountActionVersion = actionVersionRef.current;
    void syncSessionAuth(mountActionVersion, {
      isCancelled: () => cancelled,
      catchErrors: true,
    });`
      : `    const mountActionVersion = actionVersionRef.current;
    void syncBearerAuth(mountActionVersion, {
      isCancelled: () => cancelled,
      checkExpired: true,
      catchErrors: true,
    });`;

  const mountDeps =
    transport === 'session' ? '[enabled, syncSessionAuth]' : '[enabled, syncBearerAuth]';

  const handleLoginBody =
    transport === 'session'
      ? `    actionVersionRef.current += 1;
    setState((s) => ({ ...s, isLoading: true, error: null }));
    try {
      const user = await login(credentials);
      setState({ user, isAuthenticated: true, isLoading: false, error: null });
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      setState((s) => ({ ...s, isLoading: false, error }));
      throw error;
    }`
      : `    const actionVersion = ++actionVersionRef.current;
    const startCredentialGen = credentialGeneration;
    setState((s) => ({ ...s, isLoading: true, error: null }));
    try {
      const result = await runLogin(credentials);
      if (actionVersion !== actionVersionRef.current) return;
      if (result.stale || result.credentialGeneration !== credentialGeneration) {
        await syncBearerAuth(actionVersion, { catchErrors: true });
        return;
      }
      setState({ user: result.user, isAuthenticated: true, isLoading: false, error: null });
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      if (actionVersion === actionVersionRef.current) {
        if (credentialGeneration === startCredentialGen + 1) {
          setState((s) => ({ ...s, isLoading: false, error }));
        } else {
          await syncBearerAuth(actionVersion, { catchErrors: true });
        }
      }
      throw error;
    }`;

  const handleLoginDeps = transport === 'session' ? '[]' : '[syncBearerAuth]';

  const handleLogoutBody =
    transport === 'session'
      ? `    const actionVersion = ++actionVersionRef.current;
    try {
      await logout();
      if (actionVersion === actionVersionRef.current) {
        setState({ user: null, isAuthenticated: false, isLoading: false, error: null });
      }
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      if (actionVersion !== actionVersionRef.current || pendingLogoutCount > 0) throw error;
      const generation = sessionAuthGeneration;
      const data = await fetch(sessionEndpointUrl, { credentials: "include" })
        .then((response) => response.ok ? response.json() as Promise<SessionResponse> : undefined)
        .catch(() => undefined);
      if (generation !== sessionAuthGeneration || actionVersion !== actionVersionRef.current) throw error;
      if (data?.authenticated === false || (data?.authenticated === true && data.user)) {
        const user = data.authenticated ? data.user ?? null : null;
        setCsrfToken(user ? data.csrfToken ?? null : null);
        setState({ user, isAuthenticated: !!user, isLoading: false, error });
      } else {
        setState((s) => ({ ...s, isLoading: false, error }));
      }
      throw error;
    }`
      : `    const actionVersion = ++actionVersionRef.current;
    const done = logout();
    const generation = credentialGeneration;
    setState({ user: null, isAuthenticated: false, isLoading: false, error: null });
    await done;
    if (actionVersion !== actionVersionRef.current || generation !== credentialGeneration) return;
    setState({ user: null, isAuthenticated: false, isLoading: false, error: null });`;

  const handleRefreshBody =
    transport === 'session'
      ? `    const actionVersion = ++actionVersionRef.current;
    try {
      await syncSessionAuth(actionVersion);
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      if (isMountedRef.current && actionVersion === actionVersionRef.current) {
        setState((s) => ({ ...s, isLoading: false, error }));
      }
      throw error;
    }`
      : `    const actionVersion = ++actionVersionRef.current;
    try {
      await syncBearerAuth(actionVersion);
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      if (isMountedRef.current && actionVersion === actionVersionRef.current) {
        setState((s) => ({ ...s, isLoading: false, error }));
      }
      throw error;
    }`;

  const handleRefreshDeps = transport === 'session' ? '[syncSessionAuth]' : '[syncBearerAuth]';

  return `const AuthContext = createContext<(AuthState & AuthActions) | null>(null);

function useAuthState(enabled = true): AuthState & AuthActions {
  const [state, setState] = useState<AuthState>({
    user: null,
    isAuthenticated: false,
    isLoading: enabled,
    error: null,
  });
  const actionVersionRef = useRef(0);
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

${syncHelper}

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
${mountEffect}
    return () => { cancelled = true; };
  }, ${mountDeps});

  const handleLogin = useCallback(async (credentials: LoginCredentials) => {
${handleLoginBody}
  }, ${handleLoginDeps});

  const handleLogout = useCallback(async () => {
${handleLogoutBody}
  }, []);

  const handleRefreshSession = useCallback(async () => {
${handleRefreshBody}
  }, ${handleRefreshDeps});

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
    'import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";',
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
