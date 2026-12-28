import type { AICostContext } from '../../types/context.js';

/** Who and what an AI call is for; limits are scoped by it. */
export interface AISpendCall {
  provider: string;
  model: string;
  operation: string;
  tenantId?: string;
  actor?: string;
  /** The flow execution the call belongs to, when there is one. */
  runId?: string;
  /** The `costContext` the caller passed to `ctx.ai`. */
  costContext?: AICostContext;
}

/** What one limit counts together. A function returns the group, or `undefined` for none. */
export type AISpendScope =
  | 'all'
  | 'tenant'
  | 'actor'
  | 'run'
  | ((call: AISpendCall) => string | undefined);

export interface AISpendLimit {
  /** Unique name, shown when the limit refuses a call. Renaming it starts it from zero. */
  name: string;
  /** Most USD per period, as a number or a decimal string. */
  usd: number | string;
  /** Period the limit covers; `total` never resets. */
  window: 'day' | 'month' | 'total';
  /** Time zone of the day and month boundaries. Default `UTC`. */
  timezone?: string;
  /**
   * What counts together: everything (`all`, default), or each tenant, actor or flow run
   * separately. A limit does not apply to a call that has no such value, so keep an `all`
   * limit as the outer bound.
   */
  scope?: AISpendScope;
}

/** Price of a model the built-in catalog does not know. */
export type AISpendPrice =
  | {
      /** USD per million tokens, at the highest rate the provider can apply. */
      inputPerMTok: number;
      outputPerMTok: number;
    }
  | {
      /** Most USD one call can cost, for providers not billed by token. */
      maxUsdPerCall: number;
    };

export interface AISpendReservationRow {
  id: string;
  status: 'reserved' | 'dispatched';
  maxUsd: string;
  provider: string;
  model: string;
  operation: string;
  tenantId?: string;
  actor?: string;
  runId?: string;
  createdAt: Date;
}

export interface AISpendStatus {
  limit: string;
  scope?: string;
  limitUsd: string;
  spentUsd: string;
  reservedUsd: string;
  availableUsd: string;
}

/**
 * Hard AI spending limits. `reserve` holds a call's maximum cost against every limit that
 * applies, or refuses; `dispatch` turns the reservation into at most one call; `settle`
 * replaces it with the actual cost. A call whose cost never became known stays held.
 */
export interface AISpendLimiter {
  /** Throws `AIBudgetExceededError` when one limit has no room; then no limit changes. */
  reserve(call: AISpendCall, maxUsd: number | string): Promise<string>;
  /** `true` for the one caller that may send; `false` when it was dispatched or released. */
  dispatch(id: string): Promise<boolean>;
  /** Replace the reservation with the actual cost. `false`, changing nothing, when repeated. */
  settle(id: string, actualUsd: number | string): Promise<boolean>;
  /** Give the reservation back: the call was not sent, or the provider did not bill it. */
  release(id: string): Promise<boolean>;
  /** Count spend that had no reservation (speech, or anything billed outside `ctx.ai`). */
  record(call: AISpendCall, usd: number | string): Promise<void>;
  /** The limits that apply to `call`, with what is left. */
  status(call?: Partial<AISpendCall>): Promise<AISpendStatus[]>;
  /** Calls whose cost is unknown, oldest first: look them up at the provider, then settle. */
  listUnsettled(options?: {
    olderThanMs?: number;
    limit?: number;
  }): Promise<AISpendReservationRow[]>;
  /** Price for a call outside the catalog; `undefined` when there is none. */
  priceOf?(call: AISpendCall): AISpendPrice | undefined;
  /** Output cap for calls that set none. Without it such calls are refused. */
  readonly defaultMaxOutputTokens?: number;
  /** Most input tokens one image is held at. Default 50 000. */
  readonly maxImageInputTokens?: number;
  /** Attempts held for a provider that does not report its retries; unset refuses it. */
  readonly unreportedAttempts?: number;
}
