// ── AI Cost Tracking & Budget Enforcement ──
// Records per-request token usage and enforces limits.
// Costs are supplied by adapters or estimated from the model pricing catalog.

import { normalizeCost, validateTokenUsage } from './usage-validation.js';
import { z } from 'zod';
import { createErrorService } from '../errors/index.js';
import type { TokenUsage } from './provider.js';
import type { UsageAPIClient, UsageData } from './usage-client.js';
import { UsageAPIError } from './usage-client.js';

// ── Cost Record ──
export interface AICostRecord {
  id: string;
  timestamp: Date;
  model: string;
  provider: string;
  promptName?: string;
  decisionName?: string;
  operation:
    | 'generate'
    | 'extract'
    | 'classify'
    | 'decide'
    | 'embed'
    | 'transcribe'
    | 'synthesize'
    | 'transport';
  /**
   * True when the call originally streamed but fell back to a non-streaming
   * retry after the streamed text failed JSON/schema validation. Both the
   * original streamed attempt and the fallback attempt are billed, so this
   * flag is the signal consumers use to detect duplicate billing for a
   * single logical generation.
   */
  fallbackUsed?: boolean;
  usage: TokenUsage;
  /**
   * Optional provider-native media billing units for non-token workloads such
   * as speech-to-text, text-to-speech, or realtime transport.
   */
  mediaUsage?: {
    audioInputSeconds?: number;
    audioOutputSeconds?: number;
    characters?: number;
    connectionMinutes?: number;
    participantMinutes?: number;
  };
  /** Provider-reported or catalog-estimated USD cost; null when unknown. */
  cost: number | null;
  latencyMs: number;
  tenantId?: string;
  actor?: string;
  /**
   * Whether the underlying provider call completed successfully. Failed rows
   * still represent real provider-side spend and count toward budget caps.
   * Defaults to 'success' inside `createCostTracker` when the caller does
   * not set it, preserving pre-0.3.0 behavior for existing consumers.
   */
  status: 'success' | 'failed' | 'refused' | 'incomplete';
  /** Short description of the failure when `status !== 'success'`. */
  errorMessage?: string;
}

// ── Budget Config ──
export interface BudgetConfig {
  /** Max tokens per single request */
  maxTokensPerRequest?: number;
  /** Daily cost limit in USD */
  dailyCostLimit?: number;
  /** Per-tenant daily cost limit in USD */
  perTenantDailyLimit?: number;
  /** Maximum in-memory cost records retained for `getRecords()` (default: 10_000). */
  maxRecords?: number;
}

/**
 * Input type for {@link CostTracker.record}. `status` and `errorMessage` are
 * optional so pre-0.3.0 call sites keep compiling; the tracker defaults
 * `status` to `'success'` internally.
 */
export type AICostRecordInput = Omit<AICostRecord, 'id' | 'timestamp' | 'status' | 'cost'> & {
  /** Framework-generated identity shared with the persistence hook. */
  id?: string;
  timestamp?: Date;
  status?: AICostRecord['status'];
  cost?: number | null;
};

// ── Cost Tracker ──
export interface CostTracker {
  record(entry: AICostRecordInput): void;
  checkBudget(config: {
    tenantId?: string;
    estimatedTokens?: number;
    /**
     * Optional normalized USD estimate for non-token workloads. Voice/media
     * layers can compute this ahead of time and pre-check shared daily caps.
     */
    estimatedCostUsd?: number;
  }): BudgetCheckResult;
  getDailyUsage(tenantId?: string): DailyUsage;
  getRecords(): AICostRecord[];
  /** Fetch provider totals for reconciliation; does not infer per-request prices from aggregates. */
  syncCosts?(): Promise<UsageSyncResult>;
  /** True when a per-request token limit (`maxTokensPerRequest`) is configured. */
  readonly hasTokenLimit?: boolean;
}

export interface BudgetCheckResult {
  allowed: boolean;
  reason?: string;
}

export interface DailyUsage {
  totalTokens: number;
  totalCost: number;
  /** Whether cost data is available from provider APIs */
  costAvailable: boolean;
  requestCount: number;
}

export interface UsageSyncResult {
  synced: boolean;
  totalCost?: number;
  error?: string;
}

const DEFAULT_MAX_COST_RECORDS = 10_000;

const budgetSchema = z.object({
  maxTokensPerRequest: z.number().finite().nonnegative().optional(),
  dailyCostLimit: z.number().finite().nonnegative().optional(),
  perTenantDailyLimit: z.number().finite().nonnegative().optional(),
  maxRecords: z.number().int().positive().optional(),
});

const recordIdentitySchema = z.object({
  id: z.string().min(1).optional(),
  timestamp: z.date().optional(),
});

const budgetEstimateSchema = z.object({
  estimatedTokens: z.number().finite().nonnegative().optional(),
  estimatedCostUsd: z.number().finite().nonnegative().optional(),
});

interface DailyAccumulator {
  totalTokens: number;
  totalCost: number;
  requestCount: number;
  missingCostCount: number;
}

function emptyDailyAccumulator(): DailyAccumulator {
  return { totalTokens: 0, totalCost: 0, requestCount: 0, missingCostCount: 0 };
}

function getStartOfLocalDayMs(now = new Date()): number {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
}

export function createCostTracker(
  budget?: BudgetConfig,
  usageClients?: UsageAPIClient[],
): CostTracker {
  if (!budgetSchema.safeParse(budget ?? {}).success)
    throw createErrorService().validation('Invalid AI budget configuration');

  const maxRecords = budget?.maxRecords ?? DEFAULT_MAX_COST_RECORDS;
  const records: AICostRecord[] = [];
  let head = 0;

  let trackedDayStartMs = getStartOfLocalDayMs();
  let globalDaily = emptyDailyAccumulator();
  const tenantDaily = new Map<string, DailyAccumulator>();

  function toOrderedRecords(): AICostRecord[] {
    if (records.length < maxRecords || head === 0) return [...records];
    return [...records.slice(head), ...records.slice(0, head)];
  }

  function addToAccumulator(acc: DailyAccumulator, record: AICostRecord): void {
    acc.requestCount += 1;
    acc.totalTokens += record.usage.totalTokens;
    if (record.cost != null) {
      acc.totalCost += record.cost;
    } else {
      acc.missingCostCount += 1;
    }
  }

  function addRecordToDaily(record: AICostRecord): void {
    if (record.timestamp.getTime() < trackedDayStartMs) return;
    addToAccumulator(globalDaily, record);
    if (record.tenantId) {
      let tenantAcc = tenantDaily.get(record.tenantId);
      if (!tenantAcc) {
        tenantAcc = emptyDailyAccumulator();
        tenantDaily.set(record.tenantId, tenantAcc);
      }
      addToAccumulator(tenantAcc, record);
    }
  }

  function syncDay(): void {
    const todayStartMs = getStartOfLocalDayMs();
    if (todayStartMs === trackedDayStartMs) return;
    trackedDayStartMs = todayStartMs;
    globalDaily = emptyDailyAccumulator();
    tenantDaily.clear();
    // Prune prior-day records from the ring buffer on day rollover.
    const kept = toOrderedRecords().filter((r) => r.timestamp.getTime() >= trackedDayStartMs);
    records.length = 0;
    head = 0;
    for (const r of kept) {
      records.push(r);
      addRecordToDaily(r);
    }
  }

  return {
    hasTokenLimit: budget?.maxTokensPerRequest != null,
    record(entry) {
      const identity = recordIdentitySchema.safeParse(entry);
      if (!identity.success)
        throw createErrorService().validation('Invalid AI cost record identity');
      syncDay();
      const rec: AICostRecord = {
        ...entry,
        cost: normalizeCost(entry.cost),
        usage: validateTokenUsage(entry.usage),
        status: entry.status ?? 'success',
        id: identity.data.id ?? crypto.randomUUID(),
        timestamp: identity.data.timestamp ? new Date(identity.data.timestamp) : new Date(),
      };
      if (records.length < maxRecords) {
        records.push(rec);
      } else {
        records[head] = rec;
        head = (head + 1) % maxRecords;
      }
      addRecordToDaily(rec);
    },

    checkBudget(config) {
      const estimate = budgetEstimateSchema.safeParse(config);
      if (!estimate.success) return { allowed: false, reason: 'Invalid budget estimate' };
      if (budget?.maxTokensPerRequest != null && config.estimatedTokens != null) {
        if (config.estimatedTokens > budget.maxTokensPerRequest) {
          return {
            allowed: false,
            reason: `Estimated tokens (${config.estimatedTokens}) exceeds per-request limit (${budget.maxTokensPerRequest})`,
          };
        }
      }

      if (
        budget?.dailyCostLimit != null ||
        (budget?.perTenantDailyLimit != null && config.tenantId)
      ) {
        syncDay();
      }

      if (budget?.dailyCostLimit != null) {
        const projectedTotal = globalDaily.totalCost + (config.estimatedCostUsd ?? 0);
        if (globalDaily.missingCostCount > 0) {
          return {
            allowed: false,
            reason: 'Cost data unavailable for prior requests — daily budget cannot be enforced.',
          };
        }
        if (projectedTotal >= budget.dailyCostLimit) {
          return {
            allowed: false,
            reason: `Daily cost limit reached ($${projectedTotal.toFixed(4)} / $${budget.dailyCostLimit})`,
          };
        }
      }

      if (budget?.perTenantDailyLimit != null && config.tenantId) {
        const tenantAcc = tenantDaily.get(config.tenantId);
        const projectedTotal = (tenantAcc?.totalCost ?? 0) + (config.estimatedCostUsd ?? 0);
        if ((tenantAcc?.missingCostCount ?? 0) > 0) {
          return {
            allowed: false,
            reason: 'Cost data unavailable for prior requests — tenant budget cannot be enforced.',
          };
        }
        if (projectedTotal >= budget.perTenantDailyLimit) {
          return {
            allowed: false,
            reason: `Tenant daily cost limit reached ($${projectedTotal.toFixed(4)} / $${budget.perTenantDailyLimit})`,
          };
        }
      }

      return { allowed: true };
    },

    getDailyUsage(tenantId) {
      syncDay();
      const acc = tenantId ? (tenantDaily.get(tenantId) ?? emptyDailyAccumulator()) : globalDaily;
      return {
        totalTokens: acc.totalTokens,
        totalCost: acc.totalCost,
        costAvailable: acc.requestCount > 0 && acc.missingCostCount === 0,
        requestCount: acc.requestCount,
      };
    },

    getRecords() {
      syncDay();
      return toOrderedRecords();
    },

    async syncCosts() {
      if (!usageClients?.length) {
        return { synced: false, error: 'No usage API clients configured' };
      }

      try {
        const now = new Date();
        const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate());
        let totalCostFromAPIs = 0;

        for (const client of usageClients) {
          const usage: UsageData = await client.fetchUsage({ startDate: startOfDay, endDate: now });
          totalCostFromAPIs += usage.totalCost;
        }

        return { synced: true, totalCost: totalCostFromAPIs };
      } catch (err) {
        const message =
          err instanceof UsageAPIError ? err.message : 'Unknown error fetching usage data';
        return { synced: false, error: message };
      }
    },
  };
}
