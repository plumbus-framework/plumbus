import type { ScoredBlock } from '../types/result.js';
import type { KnowledgeScope } from '../types/scope.js';

/** After filtering, every dimension specified by the block matches the request. */
function specificity(scope: KnowledgeScope | undefined): number {
  if (!scope) return 0;
  return (
    Number(scope.audience !== undefined) +
    Number(scope.locale !== undefined) +
    Number(scope.tenantId !== undefined) +
    (scope.custom ? Object.keys(scope.custom).length : 0)
  );
}

function blockMatchesScope(
  blockScope: KnowledgeScope | undefined,
  requested: KnowledgeScope,
): boolean {
  if (!blockScope) return true;
  if (blockScope.audience !== undefined && blockScope.audience !== requested.audience) {
    return false;
  }
  if (blockScope.locale !== undefined && blockScope.locale !== requested.locale) {
    return false;
  }
  if (blockScope.tenantId !== undefined && blockScope.tenantId !== requested.tenantId) {
    return false;
  }
  if (blockScope.custom) {
    for (const [key, value] of Object.entries(blockScope.custom)) {
      if (requested.custom?.[key] !== value) return false;
    }
  }
  return true;
}

export function scopeSpecificityRanker(
  blocks: ScoredBlock[],
  scope: KnowledgeScope,
): ScoredBlock[] {
  return filterBlocksByScope(blocks, scope).sort(
    (a, b) => specificity(b.scope) - specificity(a.scope) || b.score - a.score,
  );
}

export function filterBlocksByScope(blocks: ScoredBlock[], scope: KnowledgeScope): ScoredBlock[] {
  return blocks.filter((b) => blockMatchesScope(b.scope, scope));
}
