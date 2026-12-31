import type { ScoredBlock } from '../types/result.js';
import type { KnowledgeScope } from '../types/scope.js';

function countMatchingDimensions(
  blockScope: KnowledgeScope | undefined,
  requested: KnowledgeScope,
): number {
  if (!blockScope) return 0;
  let count = 0;
  if (blockScope.audience !== undefined && blockScope.audience === requested.audience) {
    count += 1;
  }
  if (blockScope.locale !== undefined && blockScope.locale === requested.locale) {
    count += 1;
  }
  if (blockScope.tenantId !== undefined && blockScope.tenantId === requested.tenantId) {
    count += 1;
  }
  const bc = blockScope.custom;
  const rc = requested.custom;
  if (bc && rc) {
    for (const key in bc) {
      if (Object.hasOwn(bc, key) && rc[key] === bc[key]) {
        count += 1;
      }
    }
  }
  return count;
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
  const bc = blockScope.custom;
  if (bc) {
    const rc = requested.custom;
    for (const key in bc) {
      if (!Object.hasOwn(bc, key)) continue;
      if ((rc ? rc[key] : undefined) !== bc[key]) return false;
    }
  }
  return true;
}

/**
 * Single-pass scope match and specificity count without intermediate allocations.
 * Returns `-1` if `blockScope` does not match `requested`, or the non-negative count
 * of matching dimensions (equivalent to `countMatchingDimensions`).
 */
export function matchAndCountSpecificity(
  blockScope: KnowledgeScope | undefined,
  requested: KnowledgeScope,
): number {
  if (!blockScope) return 0;
  let count = 0;
  if (blockScope.audience !== undefined) {
    if (blockScope.audience !== requested.audience) return -1;
    count += 1;
  }
  if (blockScope.locale !== undefined) {
    if (blockScope.locale !== requested.locale) return -1;
    count += 1;
  }
  if (blockScope.tenantId !== undefined) {
    if (blockScope.tenantId !== requested.tenantId) return -1;
    count += 1;
  }
  const bc = blockScope.custom;
  if (bc) {
    const rc = requested.custom;
    for (const key in bc) {
      if (!Object.hasOwn(bc, key)) continue;
      if ((rc ? rc[key] : undefined) !== bc[key]) return -1;
      if (rc) count += 1;
    }
  }
  return count;
}

/**
 * Matches `blockCustom` against `requestedCustom` using a zero-allocation `for..in` loop.
 * Returns `-1` on mismatch; otherwise returns the count of matching custom dimensions.
 */
export function matchAndCountCustomScope(
  blockCustom: Record<string, string>,
  requestedCustom: Record<string, string> | undefined,
): number {
  let count = 0;
  for (const key in blockCustom) {
    if (!Object.hasOwn(blockCustom, key)) continue;
    if ((requestedCustom ? requestedCustom[key] : undefined) !== blockCustom[key]) {
      return -1;
    }
    if (requestedCustom) count += 1;
  }
  return count;
}

/**
 * Sorts a specificity bucket in-place by descending `score`, preserving insertion
 * order on ties. Skips sorting when the bucket is already ordered descending.
 */
export function sortBucketByScoreDesc(bucket: ScoredBlock[]): void {
  if (bucket.length <= 1) return;
  let prevScore = bucket[0]?.score ?? Number.POSITIVE_INFINITY;
  let sorted = true;
  for (let i = 1; i < bucket.length; i++) {
    const curr = bucket[i];
    if (!curr) continue;
    if (curr.score > prevScore) {
      sorted = false;
      break;
    }
    prevScore = curr.score;
  }
  if (!sorted) {
    bucket.sort((a, b) => b.score - a.score);
  }
}

export function scopeSpecificityRanker(
  blocks: ScoredBlock[],
  scope: KnowledgeScope,
): ScoredBlock[] {
  if (blocks.length === 0) return [];
  let maxSpec = -1;
  let matchedCount = 0;
  const buckets: Array<ScoredBlock[] | undefined> = [];

  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    if (!block) continue;
    const spec = matchAndCountSpecificity(block.scope, scope);
    if (spec < 0) continue;
    let bucket = buckets[spec];
    if (!bucket) {
      bucket = [];
      buckets[spec] = bucket;
      if (spec > maxSpec) maxSpec = spec;
    }
    bucket.push(block);
    matchedCount += 1;
  }

  if (matchedCount === 0) return [];

  const out: ScoredBlock[] = new Array<ScoredBlock>(matchedCount);
  let cursor = 0;
  for (let s = maxSpec; s >= 0; s--) {
    const bucket = buckets[s];
    if (!bucket) continue;
    sortBucketByScoreDesc(bucket);
    for (let i = 0; i < bucket.length; i++) {
      const block = bucket[i];
      if (block) out[cursor++] = block;
    }
  }
  return out;
}

export function filterBlocksByScope(blocks: ScoredBlock[], scope: KnowledgeScope): ScoredBlock[] {
  const out: ScoredBlock[] = [];
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    if (block && blockMatchesScope(block.scope, scope)) {
      out.push(block);
    }
  }
  return out;
}

export { blockMatchesScope, countMatchingDimensions };
