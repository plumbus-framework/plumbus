import type { ApiManifest } from '../manifest/types.js';

const DEFAULT_FORBIDDEN = ['orgId', 'tenantId'];
const forbiddenParamsCache = new WeakMap<object, ReadonlySet<string>>();

function getForbiddenParams(
  tenant: NonNullable<NonNullable<ApiManifest['policy']>['tenantRouting']>,
): ReadonlySet<string> {
  const cached = forbiddenParamsCache.get(tenant);
  if (cached) return cached;
  const forbidden = new Set<string>(DEFAULT_FORBIDDEN);
  for (const key of tenant.forbiddenParams?.path ?? []) forbidden.add(key);
  for (const key of tenant.forbiddenParams?.query ?? []) forbidden.add(key);
  for (const key of tenant.forbiddenParams?.body ?? []) forbidden.add(key);
  forbiddenParamsCache.set(tenant, forbidden);
  return forbidden;
}

export function collectExplicitTenantViolations(
  manifest: ApiManifest,
  pathParams: Record<string, unknown>,
  bodyOrQuery: unknown,
): string[] {
  const tenant = manifest.policy?.tenantRouting;
  if (tenant?.mode !== 'auth-context' || tenant.forbidExplicitTenantInput !== true) {
    return [];
  }

  const forbidden = getForbiddenParams(tenant);
  const violations: string[] = [];

  for (const key in pathParams) {
    if (Object.hasOwn(pathParams, key) && forbidden.has(key)) {
      violations.push(key);
    }
  }

  if (bodyOrQuery && typeof bodyOrQuery === 'object') {
    const fields = bodyOrQuery as Record<string, unknown>;
    for (const key in fields) {
      if (Object.hasOwn(fields, key) && forbidden.has(key)) {
        violations.push(key);
      }
    }
  }

  return violations.length <= 1 ? violations : [...new Set(violations)];
}
