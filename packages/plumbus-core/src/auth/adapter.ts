import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { createErrorService } from '../errors/index.js';
import type { AuthContext } from '../types/security.js';
import { isValidJwtSecret } from './jwt-policy.js';

/**
 * AuthAdapter normalizes an incoming request identity (e.g. a token)
 * into a standard AuthContext.
 */
export interface AuthAdapter {
  /**
   * Extract and verify credentials from the raw authorization header value.
   * Returns null if the token is missing or invalid.
   */
  authenticate(authorizationHeader: string | undefined): Promise<AuthContext | null>;
  /**
   * Audience value(s) this adapter requires in every accepted token's `aud` claim.
   * Set it only when `authenticate` rejects tokens issued for any other audience.
   * `createJwtAdapter` and `createOidcAdapter` set it from their `audience` option.
   * Consumers that must not accept tokens minted for another service (for example
   * `@plumbus/mcp` with `oauth` configured) read this marker at startup.
   */
  readonly verifiesAudience?: string | readonly string[];
}

export interface JwtAdapterConfig {
  /** Secret key for HMAC or public key for RSA/EC verification */
  secret: string;
  /** Expected issuer (iss claim) */
  issuer?: string;
  /**
   * Expected audience (aud claim). With an array, a token is accepted when its
   * `aud` contains at least one of the listed values. When set, the adapter
   * exposes the value(s) as `verifiesAudience`.
   */
  audience?: string | readonly string[];
  /** Optional maximum accepted token lifetime in seconds; omitted preserves issuer-selected finite lifetimes. */
  maxTokenLifetimeSeconds?: number;
  /**
   * Map JWT claims to AuthContext fields.
   * Defaults: sub→userId, roles→roles, scope→scopes, tenant_id→tenantId
   */
  claimMapping?: Partial<JwtClaimMapping>;
}

export interface JwtClaimMapping {
  userId: string;
  roles: string;
  scopes: string;
  tenantId: string;
}

const defaultClaimMapping: JwtClaimMapping = {
  userId: 'sub',
  roles: 'roles',
  scopes: 'scope',
  tenantId: 'tenant_id',
};

/**
 * JWT-based auth adapter. Decodes, verifies HMAC-SHA256 signatures,
 * and validates JWT tokens, mapping claims to an AuthContext.
 */
const MIN_JWT_SECRET_LENGTH = 32;
const positiveFiniteNumberSchema = z.number().finite().positive();
const nonEmptyStringSchema = z.string().min(1);
const nonEmptyStringArraySchema = z.array(nonEmptyStringSchema);
const jwtTimeClaimsSchema = z.object({
  exp: z.number().finite(),
  iat: z.number().finite().optional(),
  nbf: z.number().finite().optional(),
});

export function createJwtAdapter(config: JwtAdapterConfig): AuthAdapter {
  if (!isValidJwtSecret(config.secret)) {
    throw createErrorService().validation(
      `JWT secret must be at least ${MIN_JWT_SECRET_LENGTH} non-padding characters and must not be a development placeholder`,
    );
  }

  if (
    config.maxTokenLifetimeSeconds != null &&
    !positiveFiniteNumberSchema.safeParse(config.maxTokenLifetimeSeconds).success
  )
    throw createErrorService().validation('Invalid JWT maximum lifetime');
  const mapping = { ...defaultClaimMapping, ...config.claimMapping };
  const expectedAudiences = normalizeAudience(config.audience);
  if (expectedAudiences !== undefined && expectedAudiences.length === 0)
    throw createErrorService().validation('JWT audience must not be empty');

  let cachedSecret = config.secret;
  let cachedSecretKey = Buffer.from(cachedSecret, 'utf8');
  const expectedAudienceSet =
    expectedAudiences !== undefined && expectedAudiences.length > 4
      ? new Set(expectedAudiences)
      : undefined;

  return {
    ...(expectedAudiences !== undefined && {
      verifiesAudience: Object.freeze([...expectedAudiences]),
    }),
    async authenticate(authorizationHeader: string | undefined): Promise<AuthContext | null> {
      if (!authorizationHeader) return null;

      const token = extractBearerToken(authorizationHeader);
      if (!token) return null;

      const nextSecret = config.secret;
      if (nextSecret !== cachedSecret) {
        cachedSecretKey = Buffer.from(nextSecret, 'utf8');
        cachedSecret = nextSecret;
      }

      const verified = verifyJwtHs256(token, cachedSecretKey);
      if (!verified) return null;
      const { payload } = verified;

      // Validate issuer if configured
      if (config.issuer && payload.iss !== config.issuer) {
        return null;
      }

      // Validate audience if configured
      if (expectedAudiences !== undefined) {
        const aud = payload.aud;
        let matched = false;
        if (Array.isArray(aud)) {
          if (expectedAudienceSet !== undefined) {
            for (let i = 0; i < aud.length; i++) {
              const value = aud[i];
              if (typeof value === 'string' && expectedAudienceSet.has(value)) {
                matched = true;
                break;
              }
            }
          } else {
            for (let i = 0; i < expectedAudiences.length; i++) {
              if (aud.includes(expectedAudiences[i])) {
                matched = true;
                break;
              }
            }
          }
        } else if (typeof aud === 'string') {
          if (expectedAudienceSet !== undefined) {
            matched = expectedAudienceSet.has(aud);
          } else {
            for (let i = 0; i < expectedAudiences.length; i++) {
              if (aud === expectedAudiences[i]) {
                matched = true;
                break;
              }
            }
          }
        }
        if (!matched) {
          return null;
        }
      }

      const times = jwtTimeClaimsSchema.safeParse(payload);
      if (!times.success) return null;
      const { exp, iat, nbf } = times.data;

      const now = Date.now() / 1000;
      if (exp <= now || (nbf !== undefined && nbf > now) || (iat !== undefined && iat > now)) {
        return null;
      }
      const maxLifetime = config.maxTokenLifetimeSeconds;
      if (maxLifetime != null && exp - (iat ?? now) > maxLifetime) {
        return null;
      }

      const parsedUserId = nonEmptyStringSchema.safeParse(payload[mapping.userId]);
      if (!parsedUserId.success) return null;
      const rawUserId = parsedUserId.data;

      // Map claims to AuthContext
      const rawRoles = payload[mapping.roles];
      const rawScopes = payload[mapping.scopes];
      const rawTenantId = payload[mapping.tenantId];

      let roles: string[];
      if (Array.isArray(rawRoles)) {
        roles = new Array<string>(rawRoles.length);
        for (let i = 0; i < rawRoles.length; i++) {
          const item = rawRoles[i];
          roles[i] = typeof item === 'string' ? item : String(item);
        }
      } else if (typeof rawRoles === 'string') {
        const parts = rawRoles.split(',');
        roles = new Array<string>(parts.length);
        for (let i = 0; i < parts.length; i++) {
          roles[i] = parts[i]?.trim() ?? '';
        }
      } else {
        roles = [];
      }

      let scopes: string[];
      if (Array.isArray(rawScopes)) {
        scopes = new Array<string>(rawScopes.length);
        for (let i = 0; i < rawScopes.length; i++) {
          const item = rawScopes[i];
          scopes[i] = typeof item === 'string' ? item : String(item);
        }
      } else if (typeof rawScopes === 'string') {
        scopes = rawScopes.split(' ').filter(Boolean);
      } else {
        scopes = [];
      }

      return {
        userId: rawUserId,
        roles,
        scopes,
        tenantId: rawTenantId ? String(rawTenantId) : undefined,
        provider: 'jwt',
        sessionId: payload.sid ? String(payload.sid) : undefined,
        authenticatedAt: iat ? new Date(iat * 1000) : undefined,
      };
    },
  };
}

/** `undefined` / `''` mean "no audience check"; otherwise a list of non-empty strings. */
function normalizeAudience(audience: string | readonly string[] | undefined): string[] | undefined {
  if (audience === undefined || audience === '') return undefined;
  const list = typeof audience === 'string' ? [audience] : [...audience];
  if (!nonEmptyStringArraySchema.safeParse(list).success)
    throw createErrorService().validation('JWT audience values must be non-empty strings');
  return list;
}

function extractBearerToken(header: string): string | null {
  if (header.startsWith('Bearer ')) {
    return header.slice(7);
  }
  return null;
}

function verifyJwtHs256(
  token: string,
  secretKey: Buffer,
): { payload: Record<string, unknown> } | null {
  const dot1 = token.indexOf('.');
  if (dot1 <= 0) return null;
  const dot2 = token.indexOf('.', dot1 + 1);
  if (dot2 <= dot1 + 1 || dot2 === token.length - 1) return null;
  if (token.indexOf('.', dot2 + 1) !== -1) return null;

  const encodedHeader = token.slice(0, dot1);
  const encodedPayload = token.slice(dot1 + 1, dot2);
  const encodedSignature = token.slice(dot2 + 1);

  let header: unknown;
  try {
    header = JSON.parse(Buffer.from(encodedHeader, 'base64url').toString('utf-8'));
  } catch {
    return null;
  }

  if (
    header === null ||
    typeof header !== 'object' ||
    (header as Record<string, unknown>).alg !== 'HS256'
  ) {
    return null;
  }

  const signingInput = token.slice(0, dot2);
  const expected = createHmac('sha256', secretKey).update(signingInput).digest();
  const actual = Buffer.from(encodedSignature, 'base64url');

  if (expected.length !== actual.length) return null;
  if (!timingSafeEqual(expected, actual)) return null;

  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf-8'));
  } catch {
    return null;
  }

  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    return null;
  }
  return { payload: payload as Record<string, unknown> };
}

// ── JWT Signing ──

export interface SignJwtOptions {
  /** Secret key for HMAC-SHA256 signing */
  secret: string;
  /** Subject (userId) */
  sub: string;
  /** Roles */
  roles?: string[];
  /** Scopes */
  scopes?: string[];
  /** Tenant ID */
  tenantId?: string;
  /** Token expiration in seconds (default: 86400 = 24h) */
  expiresIn?: number;
  /** Issuer */
  issuer?: string;
  /** Expected token audience */
  audience?: string;
  /** Additional claims (reserved authentication claims are rejected) */
  claims?: Record<string, unknown>;
}

/**
 * Sign a JWT token using HMAC-SHA256.
 * Returns the signed token string (header.payload.signature).
 */
export function signJwt(options: SignJwtOptions): string {
  const reserved = ['sub', 'iat', 'exp', 'nbf', 'iss', 'aud', 'roles', 'scope', 'tenant_id'];
  if (reserved.some((claim) => Object.hasOwn(options.claims ?? {}, claim)))
    throw createErrorService().validation(
      'JWT additional claims must not override reserved authentication claims',
    );
  if (!positiveFiniteNumberSchema.safeParse(options.expiresIn ?? 86400).success)
    throw createErrorService().validation('Invalid JWT expiration');
  const now = Math.floor(Date.now() / 1000);
  const exp = now + (options.expiresIn ?? 86400);

  const header = { alg: 'HS256', typ: 'JWT' };
  const payload: Record<string, unknown> = {
    sub: options.sub,
    iat: now,
    exp,
    ...options.claims,
  };

  if (options.roles?.length) payload.roles = options.roles;
  if (options.scopes?.length) payload.scope = options.scopes.join(' ');
  if (options.tenantId) payload.tenant_id = options.tenantId;
  if (options.issuer) payload.iss = options.issuer;
  if (options.audience) payload.aud = options.audience;

  const headerB64 = Buffer.from(JSON.stringify(header)).toString('base64url');
  const payloadB64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = createHmac('sha256', options.secret)
    .update(`${headerB64}.${payloadB64}`)
    .digest('base64url');

  return `${headerB64}.${payloadB64}.${signature}`;
}
