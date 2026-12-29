import type { AuthContext } from '../types/security.js';
import type { JwtClaimMapping } from './adapter.js';

export const defaultClaimMapping: JwtClaimMapping = {
  userId: 'sub',
  roles: 'roles',
  scopes: 'scope',
  tenantId: 'tenant_id',
};

export function extractBearerToken(header: string | undefined): string | null {
  return header?.startsWith('Bearer ') ? header.slice(7) : null;
}

export function mapJwtClaims(
  payload: Record<string, unknown>,
  mapping: JwtClaimMapping,
  provider: 'jwt' | 'oidc',
): AuthContext {
  const rawRoles = payload[mapping.roles];
  const rawScopes = payload[mapping.scopes];

  return {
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
    provider,
    sessionId: payload.sid ? String(payload.sid) : undefined,
    authenticatedAt: payload.iat ? new Date((payload.iat as number) * 1000) : undefined,
  };
}
