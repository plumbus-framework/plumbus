import { PlumbusError, UnauthorizedError } from '../errors/index.js';
import { type AccessPolicy, type AuthContext, AuthRole, ErrorCode } from '../types/index.js';

export interface AuthorizationResult {
  allowed: boolean;
  reason?: string;
  /** Set when the caller presented no identity at all: a 401, not a 403. */
  unauthenticated?: boolean;
}

/**
 * The error for a refused {@link AuthorizationResult}: `unauthorized` (401) when the caller
 * is not authenticated, so a client knows to sign in; `forbidden` (403) otherwise.
 */
export function accessDenialError(
  result: AuthorizationResult,
  metadata: Record<string, unknown>,
): PlumbusError {
  if (result.unauthenticated) {
    return new UnauthorizedError(result.reason ?? 'Authentication required', metadata);
  }
  return new PlumbusError(ErrorCode.Forbidden, result.reason ?? 'Access denied', metadata);
}

const SET_THRESHOLD = 8;

const frozenArraySetCache = new WeakMap<readonly string[], ReadonlySet<string> | null>();

function getCachedFrozenSet(
  values: readonly string[],
  minLength: number,
): ReadonlySet<string> | undefined {
  if (values.length <= minLength) return undefined;
  const cached = frozenArraySetCache.get(values);
  if (cached !== undefined) return cached ?? undefined;
  if (!Array.isArray(values) || !Object.isFrozen(values)) return undefined;
  const set = new Set<string>();
  for (let i = 0; i < values.length; i++) {
    const desc = Object.getOwnPropertyDescriptor(values, i);
    if (!desc || !('value' in desc) || desc.writable || desc.configurable) {
      frozenArraySetCache.set(values, null);
      return undefined;
    }
    set.add(desc.value as string);
  }
  frozenArraySetCache.set(values, set);
  return set;
}

function hasAnyRole(
  requiredRoles: readonly string[],
  requiredRoleSet: ReadonlySet<string> | undefined,
  auth: AuthContext,
): boolean {
  const authRoles = auth.roles;

  if (requiredRoleSet !== undefined) {
    if (auth.internal === true && requiredRoleSet.has(AuthRole.System)) {
      return true;
    }
    for (let i = 0; i < authRoles.length; i++) {
      const role = authRoles[i];
      if (role !== undefined && requiredRoleSet.has(role)) {
        return true;
      }
    }
    return false;
  }

  // Unfrozen or single-element role array: never cache; use a temporary Set only when both sides are large.
  if (requiredRoles.length > SET_THRESHOLD && authRoles.length > SET_THRESHOLD) {
    if (requiredRoles.length <= authRoles.length) {
      const reqSet = new Set(requiredRoles);
      if (auth.internal === true && reqSet.has(AuthRole.System)) {
        return true;
      }
      for (let i = 0; i < authRoles.length; i++) {
        const role = authRoles[i];
        if (role !== undefined && reqSet.has(role)) {
          return true;
        }
      }
      return false;
    }
    const authSet = new Set(authRoles);
    if (auth.internal === true) {
      authSet.add(AuthRole.System);
    }
    for (let i = 0; i < requiredRoles.length; i++) {
      const role = requiredRoles[i];
      if (role !== undefined && authSet.has(role)) {
        return true;
      }
    }
    return false;
  }

  for (let i = 0; i < requiredRoles.length; i++) {
    const required = requiredRoles[i];
    if (required === undefined) continue;
    if (required === AuthRole.System && auth.internal === true) {
      return true;
    }
    if (authRoles.includes(required)) {
      return true;
    }
  }
  return false;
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
    return { allowed: false, reason: 'Authentication required', unauthenticated: true };
  }

  // Service account check — if the caller is a recognized service account, allow
  const serviceAccounts = policy.serviceAccounts;
  if (serviceAccounts && serviceAccounts.length > 0) {
    const saSet = getCachedFrozenSet(serviceAccounts, SET_THRESHOLD);
    const isServiceAccount = saSet ? saSet.has(auth.userId) : serviceAccounts.includes(auth.userId);
    if (isServiceAccount) {
      return { allowed: true };
    }
  }

  // Tenant scope enforcement
  if (policy.tenantScoped && !auth.tenantId) {
    return { allowed: false, reason: 'Tenant context required' };
  }

  // Role check — caller must have at least one required role
  const requiredRoles = policy.roles;
  if (requiredRoles && requiredRoles.length > 0) {
    const requiredRoleSet = getCachedFrozenSet(requiredRoles, 1);
    if (!hasAnyRole(requiredRoles, requiredRoleSet, auth)) {
      return {
        allowed: false,
        reason: `Required roles: ${requiredRoles.join(', ')}`,
      };
    }
  }

  // Scope check — caller must have all required scopes
  const requiredScopes = policy.scopes;
  if (requiredScopes && requiredScopes.length > 0) {
    const authScopes = auth.scopes;
    if (authScopes.length === 0) {
      return {
        allowed: false,
        reason: `Missing scopes: ${requiredScopes.join(', ')}`,
      };
    }

    let missingScopes: string[] | undefined;
    if (requiredScopes.length > SET_THRESHOLD && authScopes.length > 2) {
      const authScopeSet = new Set(authScopes);
      for (const s of requiredScopes) {
        if (!authScopeSet.has(s)) {
          if (!missingScopes) missingScopes = [];
          missingScopes.push(s);
        }
      }
    } else {
      for (const s of requiredScopes) {
        if (!authScopes.includes(s)) {
          if (!missingScopes) missingScopes = [];
          missingScopes.push(s);
        }
      }
    }

    if (missingScopes !== undefined) {
      return {
        allowed: false,
        reason: `Missing scopes: ${missingScopes.join(', ')}`,
      };
    }
  }

  return { allowed: true };
}

/**
 * Allocation-free boolean access check using caller roles pre-resolved once (with
 * `AuthRole.System` included when `auth.internal === true`). Semantics are identical
 * to `evaluateAccess(policy, auth).allowed`.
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
