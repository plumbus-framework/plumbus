// Validate provider accounting before it can affect prices or budget totals.
import { createErrorService } from '../errors/index.js';
import type { TokenUsage } from './provider.js';

function isValidAmount(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= Number.MAX_SAFE_INTEGER
  );
}

export function validateTokenUsage(usage: TokenUsage): TokenUsage {
  if (
    usage == null ||
    typeof usage !== 'object' ||
    Array.isArray(usage) ||
    !isValidAmount(usage.inputTokens) ||
    !isValidAmount(usage.outputTokens) ||
    !isValidAmount(usage.totalTokens) ||
    (usage.cachedInputTokens !== undefined && !isValidAmount(usage.cachedInputTokens)) ||
    (usage.cacheWriteTokens !== undefined && !isValidAmount(usage.cacheWriteTokens)) ||
    (usage.incomplete !== undefined && typeof usage.incomplete !== 'boolean')
  ) {
    throw createErrorService().validation('Invalid provider token usage');
  }

  const normalized: TokenUsage = {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    totalTokens: usage.totalTokens,
  };
  if (usage.cachedInputTokens !== undefined) {
    normalized.cachedInputTokens = usage.cachedInputTokens;
  }
  if (usage.cacheWriteTokens !== undefined) {
    normalized.cacheWriteTokens = usage.cacheWriteTokens;
  }
  if (usage.incomplete !== undefined) {
    normalized.incomplete = usage.incomplete;
  }
  return normalized;
}

export function normalizeCost(cost: unknown): number | null {
  return isValidAmount(cost) ? cost : null;
}
