import { AuthRole } from '../types/enums.js';
import type { AuthContext } from '../types/security.js';

/**
 * Resolve roles used for access checks. Maps deprecated `internal` to `system` for compatibility.
 */
export function resolveAuthRoles(auth: AuthContext): string[] {
  if (auth.internal === true && !auth.roles.includes(AuthRole.System)) {
    return [...auth.roles, AuthRole.System];
  }
  return [...auth.roles];
}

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
