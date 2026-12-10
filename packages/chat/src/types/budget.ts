export interface ChatUsage {
  tokensIn: number;
  tokensOut: number;
  /** Tokens served from the provider's prompt cache when reported. */
  cachedInputTokens?: number;
  /** Tokens written to the provider's prompt cache when reported. */
  cacheWriteTokens?: number;
  /** Reasoning tokens counted inside `tokensOut` when reported. */
  reasoningTokens?: number;
}

export interface ChatBudget {
  perTurn?: { tokens?: number; costUsd?: number };
  perSession?: { turns?: number; userMessages?: number; tokens?: number; costUsd?: number };
  perUser?: { turnsPerHour?: number; turnsPerDay?: number; costUsdPerDay?: number };
  perTenant?: { costUsdPerDay?: number };
  contextTokens?: number;
  actions?: { perSession?: number };
  timeout?: { perTurnSeconds?: number };
}
