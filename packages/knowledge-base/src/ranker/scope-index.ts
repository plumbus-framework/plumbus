import type { ScoredBlock } from '../types/result.js';
import type { KnowledgeScope } from '../types/scope.js';
import { estimateTokens } from './pack-blocks.js';
import {
  blockMatchesScope,
  matchAndCountCustomScope,
  matchAndCountSpecificity,
  sortBucketByScoreDesc,
} from './scope-specificity.js';

const WILD = Symbol('scope-wildcard');
type DimKey = string | typeof WILD;

type BucketRoot = Map<DimKey, Map<DimKey, Map<DimKey, ScoredBlock[]>>>;

/**
 * 3-dimension inverted bucket index over `(tenantId, locale, audience)` with wildcard slots.
 * Every lookup probes at most 2 × 2 × 2 = 8 buckets in O(1) Map lookups.
 *
 * Block scopes are treated as immutable after registration/load. As a fail-closed safeguard,
 * indexed dimensions on every candidate in visited buckets are revalidated against live
 * `block.scope` values so narrowing or revoking a block's scope in place fails closed
 * immediately and never leaks to the old tenant, locale, or audience. Widening or reassigning
 * a block to a different tenant/locale/audience is not tracked across unvisited buckets and
 * requires creating a new provider (or reloading the document collection on TTL expiry).
 *
 * Precondition: `blocks` are inserted in descending `score` order with unique scores
 * (as produced by `staticBlocks` and `documentCollection`, where `score = total - index`).
 */
export interface ScopeIndex {
  /**
   * Filter matching blocks in original insertion order (for custom rankers).
   * Returns request-local shallow copies (including cloned `scope` and `scope.custom`)
   * so custom rankers cannot mutate cached index entries across requests.
   */
  filter(scope: KnowledgeScope): ScoredBlock[];
  /** Rank matching blocks by default scope specificity + score and pack directly into `maxTokens`. */
  getPacked(scope: KnowledgeScope, maxTokens?: number): string;
}

const EMPTY_INDEX: ScopeIndex = {
  filter: () => [],
  getPacked: () => '',
};

export function cloneScope(scope: KnowledgeScope): KnowledgeScope {
  if (!scope) return scope;
  return scope.custom ? { ...scope, custom: { ...scope.custom } } : { ...scope };
}

function cloneScoredBlock(block: ScoredBlock): ScoredBlock {
  const s = block.scope;
  if (!s) {
    return { text: block.text, score: block.score };
  }
  return { text: block.text, score: block.score, scope: cloneScope(s) };
}

function buildBuckets(blocks: readonly ScoredBlock[]): BucketRoot {
  const root: BucketRoot = new Map();

  for (const block of blocks) {
    const s = block.scope;
    const tk: DimKey = s && s.tenantId !== undefined ? s.tenantId : WILD;
    let byLoc = root.get(tk);
    if (!byLoc) {
      byLoc = new Map();
      root.set(tk, byLoc);
    }
    const lk: DimKey = s && s.locale !== undefined ? s.locale : WILD;
    let byAud = byLoc.get(lk);
    if (!byAud) {
      byAud = new Map();
      byLoc.set(lk, byAud);
    }
    const ak: DimKey = s && s.audience !== undefined ? s.audience : WILD;
    let list = byAud.get(ak);
    if (!list) {
      list = [];
      byAud.set(ak, list);
    }
    list.push(block);
  }

  return root;
}

export function createScopeIndex(blocks: readonly ScoredBlock[]): ScopeIndex {
  if (blocks.length === 0) return EMPTY_INDEX;

  let root = buildBuckets(blocks);

  function filterImpl(scope: KnowledgeScope, rebuilt: boolean): ScoredBlock[] {
    const tenantId = scope.tenantId;
    const locale = scope.locale;
    const audience = scope.audience;
    const tCount = tenantId !== undefined ? 2 : 1;
    const lCount = locale !== undefined ? 2 : 1;
    const aCount = audience !== undefined ? 2 : 1;
    const rc = scope.custom;

    const filtered: ScoredBlock[] = [];
    let matchedBuckets = 0;

    for (let ti = 0; ti < tCount; ti++) {
      const tk: DimKey = tenantId !== undefined && ti === 0 ? tenantId : WILD;
      const byLoc = root.get(tk);
      if (!byLoc) continue;

      for (let li = 0; li < lCount; li++) {
        const lk: DimKey = locale !== undefined && li === 0 ? locale : WILD;
        const byAud = byLoc.get(lk);
        if (!byAud) continue;

        for (let ai = 0; ai < aCount; ai++) {
          const ak: DimKey = audience !== undefined && ai === 0 ? audience : WILD;
          const list = byAud.get(ak);
          if (!list) continue;

          const beforeLen = filtered.length;
          for (let i = 0; i < list.length; i++) {
            const block = list[i];
            if (!block) continue;
            const s = block.scope;
            const liveTk: DimKey = s && s.tenantId !== undefined ? s.tenantId : WILD;
            const liveLk: DimKey = s && s.locale !== undefined ? s.locale : WILD;
            const liveAk: DimKey = s && s.audience !== undefined ? s.audience : WILD;
            if (liveTk !== tk || liveLk !== lk || liveAk !== ak) {
              if (!rebuilt) {
                root = buildBuckets(blocks);
                return filterImpl(scope, true);
              }
              if (!blockMatchesScope(s, scope)) continue;
              filtered.push(cloneScoredBlock(block));
              continue;
            }
            const bc = s?.custom;
            if (bc && matchAndCountCustomScope(bc, rc) < 0) continue;
            filtered.push(cloneScoredBlock(block));
          }
          if (filtered.length > beforeLen) matchedBuckets += 1;
        }
      }
    }

    if (matchedBuckets > 1) {
      filtered.sort((a, b) => b.score - a.score);
    }
    return filtered;
  }

  function getPackedImpl(
    scope: KnowledgeScope,
    maxTokens: number | undefined,
    rebuilt: boolean,
  ): string {
    const tenantId = scope.tenantId;
    const locale = scope.locale;
    const audience = scope.audience;
    const tCount = tenantId !== undefined ? 2 : 1;
    const lCount = locale !== undefined ? 2 : 1;
    const aCount = audience !== undefined ? 2 : 1;
    const rc = scope.custom;

    let maxSpec = -1;
    const buckets: Array<ScoredBlock[] | undefined> = [];

    for (let ti = 0; ti < tCount; ti++) {
      const tk: DimKey = tenantId !== undefined && ti === 0 ? tenantId : WILD;
      const byLoc = root.get(tk);
      if (!byLoc) continue;
      const tSpec = tk === WILD ? 0 : 1;

      for (let li = 0; li < lCount; li++) {
        const lk: DimKey = locale !== undefined && li === 0 ? locale : WILD;
        const byAud = byLoc.get(lk);
        if (!byAud) continue;
        const tlSpec = tSpec + (lk === WILD ? 0 : 1);

        for (let ai = 0; ai < aCount; ai++) {
          const ak: DimKey = audience !== undefined && ai === 0 ? audience : WILD;
          const list = byAud.get(ak);
          if (!list) continue;
          const baseSpec = tlSpec + (ak === WILD ? 0 : 1);

          for (let i = 0; i < list.length; i++) {
            const block = list[i];
            if (!block) continue;
            const s = block.scope;
            const liveTk: DimKey = s && s.tenantId !== undefined ? s.tenantId : WILD;
            const liveLk: DimKey = s && s.locale !== undefined ? s.locale : WILD;
            const liveAk: DimKey = s && s.audience !== undefined ? s.audience : WILD;
            let spec = baseSpec;
            if (liveTk !== tk || liveLk !== lk || liveAk !== ak) {
              if (!rebuilt) {
                root = buildBuckets(blocks);
                return getPackedImpl(scope, maxTokens, true);
              }
              spec = matchAndCountSpecificity(s, scope);
              if (spec < 0) continue;
            } else {
              const bc = s?.custom;
              if (bc) {
                const customSpec = matchAndCountCustomScope(bc, rc);
                if (customSpec < 0) continue;
                spec += customSpec;
              }
            }
            let bucket = buckets[spec];
            if (!bucket) {
              bucket = [];
              buckets[spec] = bucket;
              if (spec > maxSpec) maxSpec = spec;
            }
            bucket.push(block);
          }
        }
      }
    }

    if (maxSpec < 0) return '';

    const bounded = maxTokens !== undefined && maxTokens > 0;
    const parts: string[] = [];
    let used = 0;

    for (let s = maxSpec; s >= 0; s--) {
      const bucket = buckets[s];
      if (!bucket) continue;
      sortBucketByScoreDesc(bucket);
      for (let i = 0; i < bucket.length; i++) {
        const block = bucket[i];
        if (!block) continue;
        const text = block.text;
        if (bounded) {
          const blockTokens = estimateTokens(text);
          const separatorTokens = parts.length > 0 ? 1 : 0;
          if (used + separatorTokens + blockTokens > maxTokens) {
            return parts.join('\n\n');
          }
          used += separatorTokens + blockTokens;
        }
        parts.push(text);
      }
    }

    return parts.join('\n\n');
  }

  return {
    filter(scope: KnowledgeScope): ScoredBlock[] {
      return filterImpl(scope, false);
    },

    getPacked(scope: KnowledgeScope, maxTokens?: number): string {
      return getPackedImpl(scope, maxTokens, false);
    },
  };
}
