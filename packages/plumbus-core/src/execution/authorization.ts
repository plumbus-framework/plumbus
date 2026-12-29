import { resolveAuthRoles } from './auth-roles.js';
import type { AccessPolicy, AuthContext } from '../types/security.js';

export interface AuthorizationResult {
  allowed: boolean;
  reason?: string;
}

/**
 * Evaluate an AccessPolicy against an AuthContext.
 * Deny-by-default: if no policy is provided, access is denied.
 */
export function evaluateAccess(
  policy: AccessPolicy | undefined,
  auth: AuthContext,
): AuthorizationResult {
  if (!policy) {
    return { allowed: false, reason: 'No access policy defined' };
  }

  if (policy.public) {
    return { allowed: true };
  }

  if (!auth.userId) {
    return { allowed: false, reason: 'Authentication required' };
  }

  // Service account check — if the caller is a recognized service account, allow
  if (policy.serviceAccounts?.includes(auth.userId)) {
    return { allowed: true };
  }

  if (policy.tenantScoped && !auth.tenantId) {
    return { allowed: false, reason: 'Tenant context required' };
  }

  const roles = resolveAuthRoles(auth);

  // Role check — caller must have at least one required role
  if (policy.roles && policy.roles.length > 0) {
    const hasRole = policy.roles.some((r) => roles.includes(r));
    if (!hasRole) {
      return {
        allowed: false,
        reason: `Required roles: ${policy.roles.join(', ')}`,
      };
    }
  }

  // Scope check — caller must have all required scopes
  if (policy.scopes && policy.scopes.length > 0) {
    const missingScopes = policy.scopes.filter((s) => !auth.scopes.includes(s));
    if (missingScopes.length > 0) {
      return {
        allowed: false,
        reason: `Missing scopes: ${missingScopes.join(', ')}`,
      };
    }
  }

  return { allowed: true };
}
