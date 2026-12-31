import type { AuthContext } from '../../types/security.js';

export function makeAuth(overrides: Partial<AuthContext> = {}): AuthContext {
  return {
    userId: 'user-1',
    roles: ['admin'],
    scopes: ['read', 'write'],
    provider: 'test',
    tenantId: 'tenant-1',
    ...overrides,
  };
}
