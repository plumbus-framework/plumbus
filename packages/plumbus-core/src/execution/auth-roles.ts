import { AuthRole } from '../types/enums.js';
import type { AuthContext } from '../types/security.js';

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
