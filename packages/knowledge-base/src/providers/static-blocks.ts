import type { KnowledgeProvider } from '../types/provider.js';
import type { ScoredBlock } from '../types/result.js';
import type { KnowledgeScope } from '../types/scope.js';
import { KnowledgeError, KnowledgeErrorCode } from '../internal/knowledge-error.js';
import { scopeSpecificityRanker } from '../ranker/scope-specificity.js';
import { cloneScope, createScopeIndex } from '../ranker/scope-index.js';
import { packBlocks } from '../ranker/pack-blocks.js';

export function staticBlocks(opts: {
  blocks: Array<{ text: string; scope?: KnowledgeScope }>;
  ranker?: (blocks: ScoredBlock[], scope: KnowledgeScope) => ScoredBlock[];
}): KnowledgeProvider {
  const factoryRanker = opts.ranker;
  const scored: ScoredBlock[] = opts.blocks.map((b, index) => ({
    text: b.text,
    score: opts.blocks.length - index,
    scope: b.scope,
  }));
  const index = createScopeIndex(scored);

  return {
    async getBlock(_ctx, scope, { maxTokens, ranker: callRanker } = {}) {
      const activeRanker = factoryRanker ?? callRanker;
      if (!activeRanker || activeRanker === scopeSpecificityRanker) {
        return index.getPacked(scope, maxTokens);
      }
      const filtered = index.filter(scope);
      const ranked = activeRanker(filtered, cloneScope(scope));
      return packBlocks(ranked, maxTokens);
    },
    async getTools() {
      throw new KnowledgeError(KnowledgeErrorCode.tierNotSupported, 'tier 2 getTools');
    },
    async search() {
      throw new KnowledgeError(KnowledgeErrorCode.tierNotSupported, 'tier 3 search');
    },
  };
}
