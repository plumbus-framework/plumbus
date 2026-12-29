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

function isFiniteNonNegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isValidRecordIdentity(entry: unknown): boolean {
  if (entry == null || typeof entry !== 'object' || Array.isArray(entry)) return false;
  const candidate = entry as { id?: unknown; timestamp?: unknown };
  if (
    candidate.id !== undefined &&
    (typeof candidate.id !== 'string' || candidate.id.length === 0)
  ) {
    return false;
  }
  if (
    candidate.timestamp !== undefined &&
    (!(candidate.timestamp instanceof Date) || Number.isNaN(candidate.timestamp.getTime()))
  ) {
    return false;
  }
  return true;
}

function isValidBudgetEstimate(config: unknown): boolean {
  if (config == null || typeof config !== 'object' || Array.isArray(config)) return false;
  const candidate = config as { estimatedTokens?: unknown; estimatedCostUsd?: unknown };
  if (
    candidate.estimatedTokens !== undefined &&
    !isFiniteNonNegativeNumber(candidate.estimatedTokens)
  ) {
    return false;
  }
  if (
    candidate.estimatedCostUsd !== undefined &&
    !isFiniteNonNegativeNumber(candidate.estimatedCostUsd)
  ) {
    return false;
  }
  return true;
}

interface DailyAccumulator {
  totalTokens: number;
  totalCost: number;
  requestCount: number;
  missingCostCount: number;
}

function emptyDailyAccumulator(): DailyAccumulator {
  return { totalTokens: 0, totalCost: 0, requestCount: 0, missingCostCount: 0 };
}

function getLocalDayBoundsMs(nowMs: number): { startMs: number; endMs: number } {
  const now = new Date(nowMs);
  const year = now.getFullYear();
  const month = now.getMonth();
  const day = now.getDate();
  return {
    startMs: new Date(year, month, day).getTime(),
    endMs: new Date(year, month, day + 1).getTime(),
  };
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

  const initialBounds = getLocalDayBoundsMs(Date.now());
  let trackedDayStartMs = initialBounds.startMs;
  let trackedDayEndMs = initialBounds.endMs;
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

  function syncDay(nowMs = Date.now()): void {
    if (nowMs >= trackedDayStartMs && nowMs < trackedDayEndMs) return;
    const bounds = getLocalDayBoundsMs(nowMs);
    if (bounds.startMs === trackedDayStartMs) {
      trackedDayEndMs = bounds.endMs;
      return;
    }
    trackedDayStartMs = bounds.startMs;
    trackedDayEndMs = bounds.endMs;
    globalDaily = emptyDailyAccumulator();
    tenantDaily.clear();
    // Re-seed daily budget accumulators for the new day without dropping
    // historical rows from `getRecords()` (bounded independently by `maxRecords`).
    for (const r of toOrderedRecords()) {
      addRecordToDaily(r);
    }
  }

  return {
    hasTokenLimit: budget?.maxTokensPerRequest != null,
    record(entry) {
      if (!isValidRecordIdentity(entry))
        throw createErrorService().validation('Invalid AI cost record identity');
      const nowMs = Date.now();
      syncDay(nowMs);
      const rec: AICostRecord = {
        ...entry,
        cost: normalizeCost(entry.cost),
        usage: validateTokenUsage(entry.usage),
        status: entry.status ?? 'success',
        id: entry.id ?? crypto.randomUUID(),
        timestamp: entry.timestamp ? new Date(entry.timestamp) : new Date(nowMs),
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
      if (!isValidBudgetEstimate(config))
        return { allowed: false, reason: 'Invalid budget estimate' };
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
