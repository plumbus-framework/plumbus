import { type AuthContext, AuthRole } from '../types/index.js';

/**
 * Check whether an AuthContext holds a specific role without cloning `auth.roles`.
 * Maps deprecated `internal` to `system` for compatibility.
 */
export function hasAuthRole(auth: AuthContext, role: string): boolean {
  if (role === AuthRole.System && auth.internal === true) {
    return true;
  }
  return auth.roles.includes(role);
}

/**
 * Resolve roles used for access checks. Maps deprecated `internal` to `system` for compatibility.
 */
export function resolveAuthRoles(auth: AuthContext): string[] {
  const roles = [...auth.roles];
  if (auth.internal === true && !roles.includes(AuthRole.System)) {
    roles.push(AuthRole.System);
  }
  return roles;
}
