// Validate provider accounting before it can affect prices or budget totals.
import { z } from 'zod';
import { createErrorService } from '../errors/index.js';
import type { TokenUsage } from './provider.js';

const amountSchema = z.number().finite().nonnegative().max(Number.MAX_SAFE_INTEGER);
const usageSchema = z.object({
  inputTokens: amountSchema,
  outputTokens: amountSchema,
  totalTokens: amountSchema,
  cachedInputTokens: amountSchema.optional(),
  cacheWriteTokens: amountSchema.optional(),
  // Informational: already counted in `outputTokens`, which is what is priced. Kept so a ledger
  // row carries the same usage the call reported; an unusable value (a custom adapter's NaN or
  // null) is dropped rather than failing a call that is priced without it.
  reasoningTokens: amountSchema.optional().catch(undefined),
  incomplete: z.boolean().optional(),
});

export function validateTokenUsage(usage: TokenUsage): TokenUsage {
  const parsed = usageSchema.safeParse(usage);
  if (!parsed.success) throw createErrorService().validation('Invalid provider token usage');
  const { reasoningTokens, ...counted } = parsed.data;
  // Also supports the standalone declaration emitter without strictNullChecks.
  return (reasoningTokens === undefined ? counted : parsed.data) as TokenUsage;
}

export function normalizeCost(cost: unknown): number | null {
  const parsed = amountSchema.safeParse(cost);
  return parsed.success ? parsed.data : null;
}
