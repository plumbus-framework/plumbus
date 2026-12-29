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
  // No policy → deny by default
  if (!policy) {
    return { allowed: false, reason: 'No access policy defined' };
  }

  // Public capabilities are always allowed
  if (policy.public) {
    return { allowed: true };
  }

  // Must be authenticated (have a userId)
  if (!auth.userId) {
    return { allowed: false, reason: 'Authentication required' };
  }

  // Service account check — if the caller is a recognized service account, allow
  if (policy.serviceAccounts && policy.serviceAccounts.length > 0) {
    if (auth.userId && policy.serviceAccounts.includes(auth.userId)) {
      return { allowed: true };
    }
  }

  // Tenant scope enforcement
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

/**
 * Allocation-free boolean access check using caller roles pre-resolved once via
 * `resolveAuthRoles(auth)`. Semantics are identical to `evaluateAccess(policy, auth).allowed`.
 */
export function isAccessAllowedWithRoles(
  policy: AccessPolicy | undefined,
  auth: AuthContext,
  resolvedRoles: readonly string[],
): boolean {
  if (!policy) {
    return false;
  }

  if (policy.public) {
    return true;
  }

  if (!auth.userId) {
    return false;
  }

  if (policy.serviceAccounts && policy.serviceAccounts.length > 0) {
    if (policy.serviceAccounts.includes(auth.userId)) {
      return true;
    }
  }

  if (policy.tenantScoped && !auth.tenantId) {
    return false;
  }

  if (policy.roles && policy.roles.length > 0) {
    if (resolvedRoles.length === 0) {
      return false;
    }
    let hasRole = false;
    if (resolvedRoles.length === 1) {
      hasRole = policy.roles.includes(resolvedRoles[0] as string);
    } else {
      for (let i = 0; i < policy.roles.length; i += 1) {
        if (resolvedRoles.includes(policy.roles[i] as string)) {
          hasRole = true;
          break;
        }
      }
    }
    if (!hasRole) {
      return false;
    }
  }

  if (policy.scopes && policy.scopes.length > 0) {
    for (let i = 0; i < policy.scopes.length; i += 1) {
      if (!auth.scopes.includes(policy.scopes[i] as string)) {
        return false;
      }
    }
  }

  return true;
}
