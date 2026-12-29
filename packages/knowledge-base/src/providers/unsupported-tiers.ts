import { KnowledgeError, KnowledgeErrorCode } from '../internal/knowledge-error.js';

export const unsupportedTiers = {
  async getTools() {
    throw new KnowledgeError(KnowledgeErrorCode.tierNotSupported, 'tier 2 getTools');
  },
  async search() {
    throw new KnowledgeError(KnowledgeErrorCode.tierNotSupported, 'tier 3 search');
  },
};
