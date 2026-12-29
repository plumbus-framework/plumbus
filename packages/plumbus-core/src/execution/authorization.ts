import { AuthRole } from '../types/enums.js';
import type { AccessPolicy, AuthContext } from '../types/security.js';

export interface AuthorizationResult {
  allowed: boolean;
  reason?: string;
}

const SET_THRESHOLD = 8;

interface CachedPolicySets {
  serviceAccounts: ReadonlySet<string> | undefined;
  roles: ReadonlySet<string> | undefined;
}

const frozenPolicyCache = new WeakMap<AccessPolicy, CachedPolicySets>();

function getFrozenPolicySets(policy: AccessPolicy): CachedPolicySets | undefined {
  const cached = frozenPolicyCache.get(policy);
  if (cached !== undefined) return cached;

  if (!Object.isFrozen(policy)) return undefined;

  const sa = policy.serviceAccounts;
  const roles = policy.roles;
  if (sa !== undefined && !Object.isFrozen(sa)) return undefined;
  if (roles !== undefined && !Object.isFrozen(roles)) return undefined;

  const entry: CachedPolicySets = {
    serviceAccounts: sa && sa.length > SET_THRESHOLD ? new Set(sa) : undefined,
    roles: roles && roles.length > 1 ? new Set(roles) : undefined,
  };
  frozenPolicyCache.set(policy, entry);
  return entry;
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

  // Unfrozen policy: never cache; use a temporary Set only when both sides are large.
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
    return { allowed: false, reason: 'Authentication required' };
  }

  const cachedSets = getFrozenPolicySets(policy);

  // Service account check — if the caller is a recognized service account, allow
  const serviceAccounts = policy.serviceAccounts;
  if (serviceAccounts && serviceAccounts.length > 0) {
    const isServiceAccount = cachedSets?.serviceAccounts
      ? cachedSets.serviceAccounts.has(auth.userId)
      : serviceAccounts.includes(auth.userId);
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
    if (!hasAnyRole(requiredRoles, cachedSets?.roles, auth)) {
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
      for (let i = 0; i < requiredScopes.length; i++) {
        const s = requiredScopes[i];
        if (s !== undefined && !authScopeSet.has(s)) {
          if (!missingScopes) missingScopes = [];
          missingScopes.push(s);
        }
      }
    } else {
      for (let i = 0; i < requiredScopes.length; i++) {
        const s = requiredScopes[i];
        if (s !== undefined && !authScopes.includes(s)) {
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
