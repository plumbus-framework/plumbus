import type { ApiManifest } from '../manifest/types.js';
import { forbiddenTenantKeys } from '../policy/index.js';

export function collectExplicitTenantViolations(
  manifest: ApiManifest,
  pathParams: Record<string, unknown>,
  bodyOrQuery: unknown,
): string[] {
  const tenant = manifest.policy?.tenantRouting;
  if (tenant?.mode !== 'auth-context' || tenant.forbidExplicitTenantInput !== true) {
    return [];
  }

  const forbidden = forbiddenTenantKeys(tenant);
  const violations = new Set<string>();
  for (const key of [...Object.keys(pathParams), ...Object.keys(bodyOrQuery ?? {})]) {
    if (forbidden.has(key)) {
      violations.add(key);
    }
  }
  return [...violations];
}
