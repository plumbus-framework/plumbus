// ── AI Explainability ──
// Record per AI invocation: prompt used, retrieval sources, response metadata, validation results
// Links to audit trail for traceability

import type { AuditService } from '../types/audit.js';
import type { AIDocument } from '../types/context.js';
import type { TokenUsage } from './provider.js';

// ── AI Invocation Record ──
export interface AIInvocationRecord {
  id: string;
  timestamp: Date;
  operation: 'generate' | 'extract' | 'classify' | 'retrieve' | 'decide';
  promptName?: string;
  decisionName?: string;
  model?: string;
  provider?: string;
  input: Record<string, unknown>;
  output: unknown;
  usage?: TokenUsage;
  /** RAG sources used for context */
  retrievalSources?: AIDocument[];
  /** Validation result */
  validation?: {
    passed: boolean;
    attempts: number;
    errors?: string[];
  };
  /** Security warnings raised */
  securityWarnings?: string[];
  /** Actor/tenant context */
  actor?: string;
  tenantId?: string;
  latencyMs: number;
}

// ── Explainability Tracker ──
export interface AIExplainabilityTracker {
  record(invocation: Omit<AIInvocationRecord, 'id' | 'timestamp'>): AIInvocationRecord;
  getRecords(): AIInvocationRecord[];
  getByPrompt(promptName: string): AIInvocationRecord[];
  clear?(): void;
}

export interface ExplainabilityConfig {
  /** Audit service to link invocations to audit trail */
  audit?: AuditService;
  /** Actor identifier for audit records */
  actor?: string;
  /** Maximum in-memory records retained before dropping oldest (default: 1_000). */
  maxRecords?: number;
}

const DEFAULT_MAX_EXPLAINABILITY_RECORDS = 1_000;

export function createExplainabilityTracker(
  config?: ExplainabilityConfig,
): AIExplainabilityTracker {
  const maxRecords = Math.max(
    1,
    Math.floor(config?.maxRecords ?? DEFAULT_MAX_EXPLAINABILITY_RECORDS),
  );
  const records: AIInvocationRecord[] = [];
  let head = 0;

  function toOrderedRecords(): AIInvocationRecord[] {
    if (records.length < maxRecords || head === 0) return [...records];
    return [...records.slice(head), ...records.slice(0, head)];
  }

  return {
    record(invocation) {
      const record: AIInvocationRecord = {
        ...invocation,
        id: crypto.randomUUID(),
        timestamp: new Date(),
      };
      if (records.length < maxRecords) {
        records.push(record);
      } else {
        records[head] = record;
        head = (head + 1) % maxRecords;
      }

      // Link to audit trail if configured
      if (config?.audit) {
        void Promise.resolve(
          config.audit.record(`ai.${invocation.operation}`, {
            actor: invocation.actor ?? config.actor ?? 'system',
            promptName: invocation.promptName,
            decisionName: invocation.decisionName,
            model: invocation.model,
            usage: invocation.usage,
            retrievalSourceCount: invocation.retrievalSources?.length ?? 0,
            validationAttempts: invocation.validation?.attempts,
            securityWarningCount: invocation.securityWarnings?.length ?? 0,
            latencyMs: invocation.latencyMs,
            outcome: invocation.validation?.passed !== false ? 'success' : 'failure',
          }),
        ).catch(() => {
          // Best-effort audit linkage must never cause unhandled rejections
        });
      }

      return record;
    },

    getRecords() {
      return toOrderedRecords();
    },

    getByPrompt(promptName: string) {
      return toOrderedRecords().filter((r) => r.promptName === promptName);
    },

    clear() {
      records.length = 0;
      head = 0;
    },
  };
}
