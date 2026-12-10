import type { AITokenUsage } from '@plumbus/core';
import type { ChatUsage } from '../types/budget.js';

/**
 * Convert provider/AI-service `AITokenUsage` into `ChatUsage`, carrying
 * optional cache and reasoning token counts only when reported by the provider.
 */
export function chatUsageFromAI(usage: Partial<AITokenUsage> | undefined): ChatUsage {
  const out: ChatUsage = {
    tokensIn: usage?.inputTokens ?? 0,
    tokensOut: usage?.outputTokens ?? 0,
  };
  if (typeof usage?.cachedInputTokens === 'number') {
    out.cachedInputTokens = usage.cachedInputTokens;
  }
  if (typeof usage?.cacheWriteTokens === 'number') {
    out.cacheWriteTokens = usage.cacheWriteTokens;
  }
  if (typeof usage?.reasoningTokens === 'number') {
    out.reasoningTokens = usage.reasoningTokens;
  }
  return out;
}

/** Sum two `ChatUsage` records while keeping unreported optional fields absent. */
export function addChatUsage(a: ChatUsage, b: ChatUsage): ChatUsage {
  const out: ChatUsage = {
    tokensIn: a.tokensIn + b.tokensIn,
    tokensOut: a.tokensOut + b.tokensOut,
  };
  if (a.cachedInputTokens !== undefined || b.cachedInputTokens !== undefined) {
    out.cachedInputTokens = (a.cachedInputTokens ?? 0) + (b.cachedInputTokens ?? 0);
  }
  if (a.cacheWriteTokens !== undefined || b.cacheWriteTokens !== undefined) {
    out.cacheWriteTokens = (a.cacheWriteTokens ?? 0) + (b.cacheWriteTokens ?? 0);
  }
  if (a.reasoningTokens !== undefined || b.reasoningTokens !== undefined) {
    out.reasoningTokens = (a.reasoningTokens ?? 0) + (b.reasoningTokens ?? 0);
  }
  return out;
}
