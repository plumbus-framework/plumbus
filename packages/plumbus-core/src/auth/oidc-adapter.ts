import { createPublicKey, hash, type KeyObject, verify } from 'node:crypto';
import { z } from 'zod';
import type { LoggerService } from '../types/context.js';
import type { AuthContext } from '../types/security.js';
import type { AuthAdapter, JwtClaimMapping } from './adapter.js';

// ── OIDC Adapter ──
// Validates JWTs issued by OIDC-compliant identity providers using JWKS discovery.
// Supports RS256 and ES256 signing algorithms.

export interface OidcAdapterConfig {
  /** OIDC issuer URL (e.g., https://auth.example.com) */
  issuer: string;
  /** Expected audience (client ID) */
  audience: string;
  /** JWKS URI — auto-discovered from issuer if not provided */
  jwksUri?: string;
  /** Cache JWKS keys for this many seconds (default: 3600) */
  jwksCacheTtl?: number;
  /**
   * Cache verified Bearer tokens for up to this many seconds (default: 60).
   * Cached entries are always capped at the token's `exp` claim and JWKS cache TTL,
   * and cleared immediately on JWKS refresh. Set to `0` to disable token caching.
   */
  tokenCacheTtlSeconds?: number;
  /** Claim mapping override */
  claimMapping?: Partial<JwtClaimMapping>;
  /** Custom fetch function (for testing / environments without global fetch) */
  fetchFn?: typeof fetch;
  /**
   * Clock-skew tolerance in seconds for `nbf` and `iat` checks (default: 60).
   * A token whose `nbf` or `iat` lies more than this far in the future is rejected.
   */
  clockSkewSeconds?: number;
  /**
   * Reject tokens without a numeric `exp` claim (default: true since 0.9).
   * Set `false` only if your IdP issues non-expiring tokens on purpose; such
   * tokens are then accepted and a one-time warning is logged.
   */
  requireExp?: boolean;
  /** Logger for one-time security warnings (default: `console.warn`). */
  logger?: Pick<LoggerService, 'warn'>;
}

export interface JsonWebKey {
  kty: string;
  kid?: string;
  alg?: string;
  use?: string;
  n?: string;
  e?: string;
  x?: string;
  y?: string;
  crv?: string;
}

interface JwksCache {
  keysByKid: Map<string, JsonWebKey>;
  defaultSigningKey: JsonWebKey | undefined;
  expiresAt: number;
}

const EMPTY_JWKS_CACHE: JwksCache = {
  keysByKid: new Map(),
  defaultSigningKey: undefined,
  expiresAt: 0,
};

interface VerifiedTokenCacheEntry {
  auth: AuthContext;
  cachedAtMs: number;
  expiresAtMs: number;
}

interface VerifiedJwt {
  auth: AuthContext;
  expMs: number | undefined;
}

const defaultClaimMapping: JwtClaimMapping = {
  userId: 'sub',
  roles: 'roles',
  scopes: 'scope',
  tenantId: 'tenant_id',
};

const SUPPORTED_ALGORITHMS = new Set(['RS256', 'ES256']);
const P256_RAW_SIGNATURE_BYTES = 64;
const DEFAULT_CLOCK_SKEW_SECONDS = 60;
const DEFAULT_TOKEN_CACHE_TTL_SECONDS = 60;
const MAX_VERIFIED_TOKEN_CACHE_ENTRIES = 4_096;

const tokenCacheTtlSecondsSchema = z
  .number()
  .finite()
  .positive()
  .default(DEFAULT_TOKEN_CACHE_TTL_SECONDS);

const jwkEntrySchema = z
  .object({
    kty: z.string(),
  })
  .passthrough()
  .transform((raw): JsonWebKey => {
    const key: JsonWebKey = { kty: raw.kty };
    if (typeof raw.kid === 'string') key.kid = raw.kid;
    if (typeof raw.alg === 'string') key.alg = raw.alg;
    if (typeof raw.use === 'string') key.use = raw.use;
    if (typeof raw.n === 'string') key.n = raw.n;
    if (typeof raw.e === 'string') key.e = raw.e;
    if (typeof raw.x === 'string') key.x = raw.x;
    if (typeof raw.y === 'string') key.y = raw.y;
    if (typeof raw.crv === 'string') key.crv = raw.crv;
    return key;
  });

const jwksResponseSchema = z.object({
  keys: z.array(z.unknown()),
});

function buildJwksCache(rawKeys: readonly unknown[], expiresAt: number): JwksCache {
  const keysByKid = new Map<string, JsonWebKey>();
  let defaultSigningKey: JsonWebKey | undefined;
  for (const rawKey of rawKeys) {
    const parsed = jwkEntrySchema.safeParse(rawKey);
    if (!parsed.success) continue;
    const key = parsed.data;
    if (key.kid && key.use !== 'enc' && !keysByKid.has(key.kid)) {
      keysByKid.set(key.kid, key);
    }
    if (defaultSigningKey === undefined && (key.use === 'sig' || !key.use)) {
      defaultSigningKey = key;
    }
  }
  return { keysByKid, defaultSigningKey, expiresAt };
}

function hashToken(token: string): string {
  return hash('sha256', token, 'base64');
}

function cloneAuthContext(auth: AuthContext): AuthContext {
  return {
    ...auth,
    roles: [...auth.roles],
    scopes: [...auth.scopes],
    authenticatedAt: auth.authenticatedAt ? new Date(auth.authenticatedAt.getTime()) : undefined,
  };
}

interface TemporalPolicy {
  clockSkewMs: number;
  requireExp: boolean;
  /** Called when a token without a numeric `exp` is accepted. Warns once per adapter. */
  onMissingExpAccepted: () => void;
}

/**
 * OIDC auth adapter. Validates JWT tokens from OIDC providers
 * by verifying signatures against JWKS keys fetched from the provider.
 */
export function createOidcAdapter(config: OidcAdapterConfig): AuthAdapter {
  const mapping = { ...defaultClaimMapping, ...config.claimMapping };
  const cacheTtl = (config.jwksCacheTtl ?? 3600) * 1000;
  const parsedTokenCacheTtl = tokenCacheTtlSecondsSchema.safeParse(config.tokenCacheTtlSeconds);
  const tokenCacheTtlMs = parsedTokenCacheTtl.success ? parsedTokenCacheTtl.data * 1000 : 0;
  const fetchFn = config.fetchFn ?? globalThis.fetch;

  let jwksCache: JwksCache | null = null;
  let lastRefreshAt = -Infinity;
  let refreshPromise: Promise<JwksCache> | undefined;
  let discoveredJwksUri: string | null = config.jwksUri ?? null;
  const verifiedTokenCache = new Map<string, VerifiedTokenCacheEntry>();

  let warnedMissingExp = false;
  const temporal: TemporalPolicy = {
    clockSkewMs: Math.max(0, config.clockSkewSeconds ?? DEFAULT_CLOCK_SKEW_SECONDS) * 1000,
    requireExp: config.requireExp !== false,
    onMissingExpAccepted: () => {
      if (warnedMissingExp) return;
      warnedMissingExp = true;
      const message =
        'OIDC token accepted without a numeric "exp" claim — it never expires. ' +
        'requireExp: false is set in createOidcAdapter(); remove it to reject such tokens.';
      if (config.logger) config.logger.warn(message, { issuer: config.issuer });
      else console.warn(`[plumbus] ${message}`);
    },
  };

  async function discoverJwksUri(): Promise<string> {
    if (discoveredJwksUri) return discoveredJwksUri;

    const discoveryUrl = `${config.issuer.replace(/\/$/, '')}/.well-known/openid-configuration`;
    const response = await fetchFn(discoveryUrl, { signal: AbortSignal.timeout(10_000) });
    if (!response.ok) {
      throw new Error(`OIDC discovery failed: ${response.status}`);
    }
    const doc = (await response.json()) as { jwks_uri?: string };
    if (!doc.jwks_uri) {
      throw new Error('OIDC discovery response missing jwks_uri');
    }
    discoveredJwksUri = doc.jwks_uri;
    return discoveredJwksUri;
  }

  async function fetchJwks(force = false): Promise<JwksCache> {
    if (!force && jwksCache && jwksCache.expiresAt > Date.now()) return jwksCache;
    if (refreshPromise) return refreshPromise;
    // One bounded cooldown covers all unknown kids, including random-kid floods.
    if (Date.now() - lastRefreshAt < 30_000) return jwksCache ?? EMPTY_JWKS_CACHE;
    lastRefreshAt = Date.now();
    refreshPromise = (async () => {
      const jwksUri = await discoverJwksUri();
      const response = await fetchFn(jwksUri, { signal: AbortSignal.timeout(10_000) });
      if (!response.ok) throw new Error(`JWKS fetch failed: ${response.status}`);
      const parsedJwks = jwksResponseSchema.safeParse(await response.json());
      if (!parsedJwks.success) {
        throw new Error('JWKS response missing valid keys array');
      }
      const nextCache = buildJwksCache(parsedJwks.data.keys, Date.now() + cacheTtl);
      jwksCache = nextCache;
      verifiedTokenCache.clear();
      return nextCache;
    })();
    try {
      return await refreshPromise;
    } finally {
      refreshPromise = undefined;
    }
  }

  function findKey(kid: string | undefined, cache: JwksCache): JsonWebKey | undefined {
    if (kid) {
      return cache.keysByKid.get(kid);
    }
    // If no kid in header, use the first signing key
    return cache.defaultSigningKey;
  }

  function cacheVerifiedToken(
    token: string,
    tokenHash: string | undefined,
    verified: VerifiedJwt,
    jwksExpiresAt: number,
  ): void {
    if (tokenCacheTtlMs <= 0) return;
    const now = Date.now();
    let expiresAtMs = Math.min(now + tokenCacheTtlMs, jwksExpiresAt);
    if (verified.expMs !== undefined) {
      expiresAtMs = Math.min(expiresAtMs, verified.expMs);
    }
    if (expiresAtMs <= now) return;

    const key = tokenHash ?? hashToken(token);
    if (
      !verifiedTokenCache.has(key) &&
      verifiedTokenCache.size >= MAX_VERIFIED_TOKEN_CACHE_ENTRIES
    ) {
      const oldestKey = verifiedTokenCache.keys().next().value;
      if (oldestKey !== undefined) {
        verifiedTokenCache.delete(oldestKey);
      }
    }
    verifiedTokenCache.set(key, {
      auth: cloneAuthContext(verified.auth),
      cachedAtMs: now,
      expiresAtMs,
    });
  }

  return {
    verifiesAudience: config.audience,
    async authenticate(authorizationHeader: string | undefined): Promise<AuthContext | null> {
      if (!authorizationHeader) return null;

      const token = extractBearerToken(authorizationHeader);
      if (!token) return null;

      let tokenHash: string | undefined;
      if (tokenCacheTtlMs > 0 && verifiedTokenCache.size > 0) {
        tokenHash = hashToken(token);
        const cached = verifiedTokenCache.get(tokenHash);
        if (cached) {
          const now = Date.now();
          if (now >= cached.cachedAtMs && now < cached.expiresAtMs) {
            return cloneAuthContext(cached.auth);
          }
          verifiedTokenCache.delete(tokenHash);
        }
      }

      const parts = token.split('.');
      if (parts.length !== 3) return null;

      const headerStr = parts[0];
      const payloadStr = parts[1];
      const signatureStr = parts[2];
      if (!headerStr || !payloadStr || !signatureStr) return null;

      // Decode header to get kid and alg
      let header: { kid?: string; alg?: string };
      try {
        header = JSON.parse(Buffer.from(headerStr, 'base64url').toString('utf-8'));
      } catch {
        return null;
      }

      if (!header.alg || !SUPPORTED_ALGORITHMS.has(header.alg)) {
        return null;
      }

      // Fetch JWKS and find matching key
      let jwks: JwksCache;
      try {
        jwks = await fetchJwks();
      } catch {
        return null;
      }

      let jwk = findKey(header.kid, jwks);
      if (!jwk) {
        // Key not found — try refreshing cache in case of rotation
        try {
          jwks = await fetchJwks(true);
        } catch {
          return null;
        }
        jwk = findKey(header.kid, jwks);
        if (!jwk) return null;
      }

      const verified = verifyAndMap(
        token,
        headerStr,
        payloadStr,
        signatureStr,
        jwk,
        header.alg,
        config,
        mapping,
        temporal,
      );
      if (!verified) return null;

      if (jwks === jwksCache) {
        cacheVerifiedToken(token, tokenHash, verified, jwks.expiresAt);
      }
      return verified.auth;
    },
  };
}

// Cache parsed KeyObjects per JWK object reference; entries GC automatically on JWKS rotation.
const jwkPublicKeyCache = new WeakMap<JsonWebKey, KeyObject>();

function getPublicKeyForJwk(jwk: JsonWebKey): KeyObject {
  const cached = jwkPublicKeyCache.get(jwk);
  if (cached) return cached;
  const key = createPublicKey({ key: jwk as JsonWebKeyInput, format: 'jwk' });
  jwkPublicKeyCache.set(jwk, key);
  return key;
}

function verifyAndMap(
  _token: string,
  headerStr: string,
  payloadStr: string,
  signatureStr: string,
  jwk: JsonWebKey,
  alg: string,
  config: OidcAdapterConfig,
  mapping: JwtClaimMapping,
  temporal: TemporalPolicy,
): VerifiedJwt | null {
  if (
    (jwk.alg && jwk.alg !== alg) ||
    (alg === 'RS256' && jwk.kty !== 'RSA') ||
    (alg === 'ES256' && (jwk.kty !== 'EC' || jwk.crv !== 'P-256'))
  )
    return null;

  // Verify signature
  try {
    const publicKey = getPublicKeyForJwk(jwk);
    const algorithm = alg === 'RS256' ? 'RSA-SHA256' : 'SHA256';
    const signatureBuffer = Buffer.from(signatureStr, 'base64url');
    const data = `${headerStr}.${payloadStr}`;
    // JWTs carry ECDSA signatures as raw r||s, 64 bytes for P-256 (RFC 7518, 3.4). Node reads
    // DER by default; issuers that send DER have always been accepted and still are.
    const signed = Buffer.from(data);
    const valid =
      (alg === 'ES256' &&
        signatureBuffer.length === P256_RAW_SIGNATURE_BYTES &&
        verify(
          algorithm,
          signed,
          { key: publicKey, dsaEncoding: 'ieee-p1363' },
          signatureBuffer,
        )) ||
      verify(algorithm, signed, publicKey, signatureBuffer);
    if (!valid) return null;
  } catch {
    return null;
  }

  // Decode payload
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(Buffer.from(payloadStr, 'base64url').toString('utf-8'));
  } catch {
    return null;
  }

  // Validate issuer
  if (payload.iss !== config.issuer) return null;

  // Validate audience
  const aud = payload.aud;
  const audiences = Array.isArray(aud) ? aud : [aud];
  if (!audiences.includes(config.audience)) return null;

  // Temporal claims
  const now = Date.now();
  const exp = payload.exp;
  let expMs: number | undefined;
  if (typeof exp === 'number' && Number.isFinite(exp)) {
    expMs = exp * 1000;
    if (expMs < now) return null;
  } else if (temporal.requireExp) {
    return null;
  }

  // Not yet valid (nbf) or issued in the future (iat), beyond the clock-skew tolerance.
  const nbf = payload.nbf;
  if (typeof nbf === 'number' && nbf * 1000 > now + temporal.clockSkewMs) return null;
  const iat = payload.iat;
  if (typeof iat === 'number' && iat * 1000 > now + temporal.clockSkewMs) return null;

  if (expMs === undefined) temporal.onMissingExpAccepted();

  // Map claims to AuthContext
  const rawRoles = payload[mapping.roles];
  const rawScopes = payload[mapping.scopes];

  return {
    auth: {
      userId: String(payload[mapping.userId] ?? ''),
      roles: Array.isArray(rawRoles)
        ? rawRoles.map(String)
        : typeof rawRoles === 'string'
          ? rawRoles.split(',').map((s: string) => s.trim())
          : [],
      scopes: Array.isArray(rawScopes)
        ? rawScopes.map(String)
        : typeof rawScopes === 'string'
          ? rawScopes.split(' ').filter(Boolean)
          : [],
      tenantId: payload[mapping.tenantId] ? String(payload[mapping.tenantId]) : undefined,
      provider: 'oidc',
      sessionId: payload.sid ? String(payload.sid) : undefined,
      authenticatedAt: payload.iat ? new Date((payload.iat as number) * 1000) : undefined,
    },
    expMs,
  };
}

function extractBearerToken(header: string): string | null {
  if (header.startsWith('Bearer ')) {
    return header.slice(7);
  }
  return null;
}

// Node.js crypto accepts JWK as this shape
type JsonWebKeyInput = {
  kty: string;
  n?: string;
  e?: string;
  x?: string;
  y?: string;
  crv?: string;
};
