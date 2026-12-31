import { isApiExposed, type CapabilityContract } from '@plumbus/core';
import { extractPathParamNames } from '../manifest/path-params.js';
import { indexCapabilities, resolveExposure, type ApiManifest } from '../manifest/index.js';
import type { ApiPolicy } from './types.js';
import type { ApiPolicyFinding } from './finding.js';

function getInputFieldNames(cap: CapabilityContract): string[] {
  const def = (cap.input as { _def?: { typeName?: string; shape?: () => Record<string, unknown> } })
    ._def;
  if (def?.typeName === 'ZodObject' && typeof def.shape === 'function') {
    return Object.keys(def.shape());
  }
  return [];
}

export function forbiddenTenantKeys(tenant: NonNullable<ApiPolicy['tenantRouting']>): Set<string> {
  const params = tenant.forbiddenParams;
  return new Set([
    'orgId',
    'tenantId',
    ...(params?.path ?? []),
    ...(params?.query ?? []),
    ...(params?.body ?? []),
  ]);
}

export function validatePolicy(
  manifest: ApiManifest,
  caps: CapabilityContract[],
): ApiPolicyFinding[] {
  const findings: ApiPolicyFinding[] = [];
  const policy = manifest.policy;
  const capMap = indexCapabilities(caps);
  const tenant = policy?.tenantRouting;
  const forbidden =
    tenant?.mode === 'auth-context' && tenant.forbidExplicitTenantInput
      ? forbiddenTenantKeys(tenant)
      : undefined;

  for (const entry of manifest.expose) {
    const cap = capMap.get(entry.capability);
    if (!cap || !isApiExposed(cap)) {
      continue;
    }

    const resolved = resolveExposure(cap, entry);

    if (cap.access?.public === true && resolved.test?.enabled === true) {
      findings.push({
        code: 'policy.public-test-forbidden',
        message: `Public capability "${entry.capability}" must not enable test intent`,
        capability: entry.capability,
        operationId: resolved.operationId,
      });
    }

    if (!policy) {
      continue;
    }

    const method = resolved.method;
    const forbidMutation = policy.methodSemantics?.forbidMutationOverGet !== false;

    if (forbidMutation && method === 'GET' && (cap.kind === 'action' || cap.kind === 'job')) {
      findings.push({
        code: 'policy.mutation-over-get',
        message: `Capability "${entry.capability}" (${cap.kind}) must not be exposed via GET`,
        capability: entry.capability,
        operationId: resolved.operationId,
      });
    }

    const forbidGetBody = policy.methodSemantics?.forbidGetBody !== false;
    if (forbidGetBody && method === 'GET' && cap.kind !== 'query') {
      const fields = getInputFieldNames(cap);
      const pathParams = new Set(extractPathParamNames(resolved.path));
      const nonPathFields = fields.filter((f) => !pathParams.has(f));
      if (nonPathFields.length > 0) {
        findings.push({
          code: 'policy.get-with-body',
          message: `GET operation "${resolved.operationId}" (${cap.kind}) has non-path input fields that imply a request body: ${nonPathFields.join(', ')}`,
          capability: entry.capability,
          operationId: resolved.operationId,
        });
      }
    }

    if (forbidden) {
      for (const param of extractPathParamNames(resolved.path)) {
        if (forbidden.has(param)) {
          findings.push({
            code: 'policy.tenant-input-forbidden',
            message: `Tenant/org parameter "${param}" must not appear in path when tenantRouting.mode is auth-context`,
            capability: entry.capability,
            operationId: resolved.operationId,
          });
        }
      }

      for (const field of getInputFieldNames(cap)) {
        if (forbidden.has(field)) {
          findings.push({
            code: 'policy.tenant-input-forbidden',
            message: `Tenant/org field "${field}" must not appear in input when tenantRouting.mode is auth-context`,
            capability: entry.capability,
            operationId: resolved.operationId,
          });
        }
      }
    }
  }

  return findings;
}
