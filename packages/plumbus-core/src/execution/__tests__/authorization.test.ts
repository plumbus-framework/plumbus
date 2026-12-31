import { describe, expect, it } from 'vitest';
import type { AccessPolicy, AuthContext } from '../../types/security.js';
import { accessDenialError, evaluateAccess, isAccessAllowedWithRoles } from '../authorization.js';

function makeAuth(overrides: Partial<AuthContext> = {}): AuthContext {
  return {
    userId: 'user-1',
    roles: ['editor'],
    scopes: ['read', 'write'],
    provider: 'test',
    tenantId: 'tenant-1',
    ...overrides,
  };
}

describe('evaluateAccess', () => {
  it('denies when no policy is provided', () => {
    const result = evaluateAccess(undefined, makeAuth());
    expect(result.allowed).toBe(false);
    expect(result.reason).toContain('No access policy');
  });

  it('allows public capabilities without authentication', () => {
    const policy: AccessPolicy = { public: true };
    const result = evaluateAccess(policy, makeAuth({ userId: undefined }));
    expect(result.allowed).toBe(true);
  });

  it('denies unauthenticated non-public access', () => {
    const policy: AccessPolicy = { roles: ['admin'] };
    const result = evaluateAccess(policy, makeAuth({ userId: undefined }));
    expect(result.allowed).toBe(false);
    expect(result.reason).toContain('Authentication required');
    expect(result.unauthenticated).toBe(true);
  });

  it('turns a refusal into unauthorized (401) without identity and forbidden (403) with one', () => {
    const anonymous = evaluateAccess({ roles: ['admin'] }, makeAuth({ userId: undefined }));
    const signedIn = evaluateAccess(
      { roles: ['admin'] },
      makeAuth({ userId: 'u1', roles: ['viewer'] }),
    );
    expect(signedIn.unauthenticated).toBeUndefined();
    expect(accessDenialError(anonymous, { capability: 'c' })).toMatchObject({
      code: 'unauthorized',
      metadata: { capability: 'c' },
    });
    expect(accessDenialError(signedIn, { capability: 'c' })).toMatchObject({ code: 'forbidden' });
  });

  it('allows when caller has a required role', () => {
    const policy: AccessPolicy = { roles: ['editor', 'admin'] };
    const result = evaluateAccess(policy, makeAuth({ roles: ['editor'] }));
    expect(result.allowed).toBe(true);
  });

  it('denies when caller lacks required roles', () => {
    const policy: AccessPolicy = { roles: ['admin'] };
    const result = evaluateAccess(policy, makeAuth({ roles: ['viewer'] }));
    expect(result.allowed).toBe(false);
    expect(result.reason).toContain('Required roles');
  });

  it('allows when caller has all required scopes', () => {
    const policy: AccessPolicy = { scopes: ['read', 'write'] };
    const result = evaluateAccess(policy, makeAuth({ scopes: ['read', 'write', 'delete'] }));
    expect(result.allowed).toBe(true);
  });

  it('denies when caller is missing a required scope', () => {
    const policy: AccessPolicy = { scopes: ['read', 'admin'] };
    const result = evaluateAccess(policy, makeAuth({ scopes: ['read'] }));
    expect(result.allowed).toBe(false);
    expect(result.reason).toContain('Missing scopes: admin');
  });

  it('denies tenant-scoped access without tenantId', () => {
    const policy: AccessPolicy = { tenantScoped: true };
    const result = evaluateAccess(policy, makeAuth({ tenantId: undefined }));
    expect(result.allowed).toBe(false);
    expect(result.reason).toContain('Tenant context required');
  });

  it('allows tenant-scoped access with tenantId', () => {
    const policy: AccessPolicy = { tenantScoped: true };
    const result = evaluateAccess(policy, makeAuth({ tenantId: 't-1' }));
    expect(result.allowed).toBe(true);
  });

  it('allows recognized service accounts', () => {
    const policy: AccessPolicy = {
      serviceAccounts: ['svc-worker'],
      roles: ['admin'],
    };
    const result = evaluateAccess(policy, makeAuth({ userId: 'svc-worker', roles: [] }));
    expect(result.allowed).toBe(true);
  });

  it('falls through to role check for non-service accounts', () => {
    const policy: AccessPolicy = {
      serviceAccounts: ['svc-worker'],
      roles: ['admin'],
    };
    const result = evaluateAccess(policy, makeAuth({ userId: 'regular-user', roles: ['viewer'] }));
    expect(result.allowed).toBe(false);
  });

  it('allows when both roles and scopes match', () => {
    const policy: AccessPolicy = {
      roles: ['editor'],
      scopes: ['write'],
    };
    const result = evaluateAccess(
      policy,
      makeAuth({ roles: ['editor'], scopes: ['read', 'write'] }),
    );
    expect(result.allowed).toBe(true);
  });

  it('allows system role when policy opts in', () => {
    const policy: AccessPolicy = { roles: ['admin', 'system'], tenantScoped: true };
    const result = evaluateAccess(policy, makeAuth({ roles: ['system'], tenantId: 't-1' }));
    expect(result.allowed).toBe(true);
  });

  it('denies system role when policy does not include system', () => {
    const policy: AccessPolicy = { roles: ['admin'], tenantScoped: true };
    const result = evaluateAccess(policy, makeAuth({ roles: ['system'], tenantId: 't-1' }));
    expect(result.allowed).toBe(false);
    expect(result.reason).toContain('Required roles');
  });

  it('maps deprecated internal flag to system role for compatibility', () => {
    const policy: AccessPolicy = { roles: ['system'], tenantScoped: true };
    const result = evaluateAccess(policy, makeAuth({ roles: [], internal: true, tenantId: 't-1' }));
    expect(result.allowed).toBe(true);
  });

  it('still enforces tenant scoping for system callers', () => {
    const policy: AccessPolicy = { roles: ['system'], tenantScoped: true };
    const result = evaluateAccess(policy, makeAuth({ roles: ['system'], tenantId: undefined }));
    expect(result.allowed).toBe(false);
    expect(result.reason).toContain('Tenant context required');
  });

  it('never serves stale cache when an unfrozen policy or its arrays are mutated', () => {
    const roles = ['admin', 'ops'];
    const serviceAccounts = Array.from({ length: 12 }, (_, i) => `svc-${i}`);
    const scopes = Array.from({ length: 12 }, (_, i) => `scope:${i}`);
    const policy: AccessPolicy = { roles, serviceAccounts, scopes };
    const auth = makeAuth({
      userId: 'user-1',
      roles: ['editor'],
      scopes: Array.from({ length: 12 }, (_, i) => `scope:${i}`),
    });

    // Initially denied because caller lacks admin/ops
    expect(evaluateAccess(policy, auth).allowed).toBe(false);

    // Mutate unfrozen roles array in place → must immediately allow
    roles.push('editor');
    expect(evaluateAccess(policy, auth).allowed).toBe(true);

    // Mutate unfrozen scopes array in place → must immediately deny
    scopes.push('scope:extra');
    const deniedScope = evaluateAccess(policy, auth);
    expect(deniedScope.allowed).toBe(false);
    expect(deniedScope.reason).toBe('Missing scopes: scope:extra');

    // Mutate unfrozen serviceAccounts in place → must immediately allow service account
    serviceAccounts.push('user-1');
    expect(evaluateAccess(policy, auth).allowed).toBe(true);

    // Shallowly frozen policy with unfrozen nested arrays must also never cache stale data
    const nestedRoles = ['admin'];
    const shallowFrozenPolicy = Object.freeze({ roles: nestedRoles });
    expect(evaluateAccess(shallowFrozenPolicy, makeAuth({ roles: ['editor'] })).allowed).toBe(
      false,
    );
    nestedRoles.push('editor');
    expect(evaluateAccess(shallowFrozenPolicy, makeAuth({ roles: ['editor'] })).allowed).toBe(true);
  });

  it('handles deeply frozen large policies (250 roles, 250 scopes, 20 service accounts)', () => {
    const roles = Array.from({ length: 250 }, (_, i) => `role_${i}`);
    const scopes = Array.from({ length: 250 }, (_, i) => `scope:${i}`);
    const serviceAccounts = Array.from({ length: 20 }, (_, i) => `svc_${i}`);
    const policy: AccessPolicy = {
      tenantScoped: true,
      roles,
      scopes,
      serviceAccounts,
    };
    Object.freeze(roles);
    Object.freeze(scopes);
    Object.freeze(serviceAccounts);
    Object.freeze(policy);

    // Service account hit via cached Set
    expect(
      evaluateAccess(
        policy,
        makeAuth({ userId: 'svc_19', roles: [], scopes: [], tenantId: undefined }),
      ).allowed,
    ).toBe(true);

    // Role & scope allow via cached Set + scope Set
    const fullAuth = makeAuth({
      roles: ['unrelated', 'role_249'],
      scopes: [...scopes].reverse(),
    });
    expect(evaluateAccess(policy, fullAuth).allowed).toBe(true);

    // Missing two scopes reported in policy order
    const missingAuth = makeAuth({
      roles: ['role_0'],
      scopes: scopes.filter((s) => s !== 'scope:10' && s !== 'scope:200'),
    });
    const missingResult = evaluateAccess(policy, missingAuth);
    expect(missingResult.allowed).toBe(false);
    expect(missingResult.reason).toBe('Missing scopes: scope:10, scope:200');

    // Empty auth scopes reports all missing scopes
    const emptyScopeResult = evaluateAccess(policy, makeAuth({ roles: ['role_0'], scopes: [] }));
    expect(emptyScopeResult.allowed).toBe(false);
    expect(emptyScopeResult.reason).toContain('Missing scopes: scope:0');

    // Deprecated internal flag maps to system role on deeply frozen policy
    const systemRoles = ['admin', 'system'];
    const systemPolicy: AccessPolicy = {
      roles: systemRoles,
    };
    Object.freeze(systemRoles);
    Object.freeze(systemPolicy);
    expect(evaluateAccess(systemPolicy, makeAuth({ roles: [], internal: true })).allowed).toBe(
      true,
    );
  });

  it('denies access when required scopes contain undefined on both linear and Set branches', () => {
    // Linear branch (<=8 required scopes)
    const onlyUndefined: AccessPolicy = {
      scopes: [undefined as unknown as string],
    };
    expect(evaluateAccess(onlyUndefined, makeAuth({ scopes: ['read', 'write'] })).allowed).toBe(
      false,
    );

    const mixedLinear: AccessPolicy = {
      scopes: ['read', undefined as unknown as string],
    };
    expect(evaluateAccess(mixedLinear, makeAuth({ scopes: ['read', 'write'] })).allowed).toBe(
      false,
    );

    // Set branch (>8 required scopes, >2 caller scopes)
    const baseScopes = Array.from({ length: 8 }, (_, i) => `scope:${i}`);
    const callerScopes = [...baseScopes, 'extra'];

    const onlyUndefinedSet: AccessPolicy = {
      scopes: Array.from({ length: 9 }, () => undefined as unknown as string),
    };
    expect(evaluateAccess(onlyUndefinedSet, makeAuth({ scopes: callerScopes })).allowed).toBe(
      false,
    );

    const mixedSet: AccessPolicy = {
      scopes: [...baseScopes, undefined as unknown as string],
    };
    expect(evaluateAccess(mixedSet, makeAuth({ scopes: callerScopes })).allowed).toBe(false);
  });

  it('never serves stale cache on a frozen policy with dynamic getters', () => {
    let currentRoles: readonly string[] = Object.freeze(['admin', 'ops']);
    let currentServiceAccounts: readonly string[] = Object.freeze(
      Array.from({ length: 12 }, (_, i) => `svc-${i}`),
    );

    const dynamicFrozenPolicy: AccessPolicy = Object.freeze({
      get roles() {
        return currentRoles as string[];
      },
      get serviceAccounts() {
        return currentServiceAccounts as string[];
      },
    });

    const adminAuth = makeAuth({ userId: 'user-admin', roles: ['admin'] });
    const viewerAuth = makeAuth({ userId: 'user-viewer', roles: ['viewer'] });
    const svcAuth = makeAuth({ userId: 'svc-0', roles: [] });

    // Initial evaluation caches the initial frozen arrays
    expect(evaluateAccess(dynamicFrozenPolicy, adminAuth).allowed).toBe(true);
    expect(evaluateAccess(dynamicFrozenPolicy, viewerAuth).allowed).toBe(false);
    expect(evaluateAccess(dynamicFrozenPolicy, svcAuth).allowed).toBe(true);

    // Switching roles getter to a single-element frozen array immediately revokes admin access
    currentRoles = Object.freeze(['viewer']);
    expect(evaluateAccess(dynamicFrozenPolicy, adminAuth).allowed).toBe(false);
    expect(evaluateAccess(dynamicFrozenPolicy, viewerAuth).allowed).toBe(true);

    // Switching roles getter to another multi-element frozen array updates immediately
    currentRoles = Object.freeze(['auditor', 'support']);
    expect(evaluateAccess(dynamicFrozenPolicy, viewerAuth).allowed).toBe(false);
    expect(evaluateAccess(dynamicFrozenPolicy, makeAuth({ roles: ['auditor'] })).allowed).toBe(
      true,
    );

    // Switching serviceAccounts getter immediately revokes the previous service account
    currentServiceAccounts = Object.freeze(Array.from({ length: 12 }, (_, i) => `other-svc-${i}`));
    expect(evaluateAccess(dynamicFrozenPolicy, svcAuth).allowed).toBe(false);
    expect(
      evaluateAccess(dynamicFrozenPolicy, makeAuth({ userId: 'other-svc-0', roles: [] })).allowed,
    ).toBe(true);
  });

  it('never caches frozen roles or serviceAccounts arrays with accessor-backed indices', () => {
    let dynamicRole = 'admin';
    const roles = ['ops', 'auditor'];
    Object.defineProperty(roles, 0, {
      get() {
        return dynamicRole;
      },
      enumerable: true,
      configurable: false,
    });
    Object.freeze(roles);

    let dynamicServiceAccount = 'svc-a';
    const serviceAccounts = Array.from({ length: 10 }, (_, i) => `svc-${i}`);
    Object.defineProperty(serviceAccounts, 0, {
      get() {
        return dynamicServiceAccount;
      },
      enumerable: true,
      configurable: false,
    });
    Object.freeze(serviceAccounts);

    const policy: AccessPolicy = Object.freeze({ roles, serviceAccounts });

    const adminAuth = makeAuth({ userId: 'user-admin', roles: ['admin'] });
    const viewerAuth = makeAuth({ userId: 'user-viewer', roles: ['viewer'] });
    const svcAAuth = makeAuth({ userId: 'svc-a', roles: [] });
    const svcBAuth = makeAuth({ userId: 'svc-b', roles: [] });

    // Initial evaluation allows 'admin' role and 'svc-a' service account
    expect(evaluateAccess(policy, adminAuth).allowed).toBe(true);
    expect(evaluateAccess(policy, viewerAuth).allowed).toBe(false);
    expect(evaluateAccess(policy, svcAAuth).allowed).toBe(true);
    expect(evaluateAccess(policy, svcBAuth).allowed).toBe(false);

    // Changing the accessor return value immediately revokes 'admin' and allows 'viewer'
    dynamicRole = 'viewer';
    expect(evaluateAccess(policy, adminAuth).allowed).toBe(false);
    expect(evaluateAccess(policy, viewerAuth).allowed).toBe(true);

    // Changing the accessor return value immediately revokes 'svc-a' and allows 'svc-b'
    dynamicServiceAccount = 'svc-b';
    expect(evaluateAccess(policy, svcAAuth).allowed).toBe(false);
    expect(evaluateAccess(policy, svcBAuth).allowed).toBe(true);
  });

  it('isAccessAllowedWithRoles matches evaluateAccess().allowed across policies and caller shapes', () => {
    const policies: (AccessPolicy | undefined)[] = [
      undefined,
      {},
      { public: true },
      { roles: ['admin'] },
      { roles: ['system'] },
      { roles: ['admin', 'ops'], tenantScoped: true },
      { scopes: ['orders:read', 'orders:write'] },
      { serviceAccounts: ['svc-bot'], roles: ['admin'] },
      { serviceAccounts: ['svc-bot'], tenantScoped: true },
    ];
    const callers: AuthContext[] = [
      { userId: undefined, roles: [], scopes: [], provider: 'anonymous' },
      makeAuth({ userId: 'u-1', roles: [], scopes: [], tenantId: undefined }),
      makeAuth({ userId: 'u-1', roles: ['admin'], scopes: ['orders:read'] }),
      makeAuth({
        userId: 'u-1',
        roles: ['ops'],
        scopes: ['orders:read', 'orders:write'],
        tenantId: 't-1',
      }),
      makeAuth({ userId: 'u-int', roles: [], scopes: [], internal: true }),
      makeAuth({ userId: 'svc-bot', roles: [], scopes: [], tenantId: undefined }),
    ];

    for (const policy of policies) {
      for (const caller of callers) {
        const resolvedRoles =
          caller.internal === true && !caller.roles.includes('system')
            ? [...caller.roles, 'system']
            : [...caller.roles];
        expect(isAccessAllowedWithRoles(policy, caller, resolvedRoles)).toBe(
          evaluateAccess(policy, caller).allowed,
        );
      }
    }
  });
});
