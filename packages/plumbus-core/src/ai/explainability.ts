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
const MAX_SNAPSHOT_DEPTH = 64;

function isRawJSONValue(value: unknown): boolean {
  const jsonWithRaw = JSON as typeof JSON & { isRawJSON?: (v: unknown) => boolean };
  return typeof jsonWithRaw.isRawJSON === 'function' && jsonWithRaw.isRawJSON(value);
}

function setOwnProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === '__proto__') {
    Object.defineProperty(target, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  } else {
    target[key] = value;
  }
}

function snapshotValueInternal<T>(
  value: T,
  seen: WeakMap<object, unknown>,
  active: Set<object>,
  activeToJson: Map<object, Set<string>>,
  depth: number,
  propKey = '',
  skipToJson = false,
): T {
  try {
    if (value === null || typeof value !== 'object') {
      return value;
    }
    if (isRawJSONValue(value)) {
      return value;
    }
    const current = value as object;

    if (depth >= MAX_SNAPSHOT_DEPTH) {
      return '[max depth]' as unknown as T;
    }
    if (current instanceof Date) {
      return new Date(current.getTime()) as T;
    }
    if (current instanceof RegExp) {
      return new RegExp(current.source, current.flags) as T;
    }
    if (current instanceof Error) {
      const existingErr = seen.get(current);
      if (existingErr !== undefined) return existingErr as T;
      const errCopy: Record<string, unknown> = {
        name: current.name,
        message: current.message,
      };
      seen.set(current, errCopy);
      return errCopy as T;
    }
    if (current instanceof URL) {
      return current.href as unknown as T;
    }
    if (typeof Buffer !== 'undefined' && Buffer.isBuffer(current)) {
      return Buffer.from(current) as T;
    }
    if (ArrayBuffer.isView(current)) {
      if (current instanceof DataView) {
        return new DataView(
          current.buffer.slice(current.byteOffset, current.byteOffset + current.byteLength),
        ) as T;
      }
      return (current as unknown as Uint8Array).slice() as T;
    }
    if (current instanceof ArrayBuffer) {
      return current.slice(0) as T;
    }
    if (current instanceof Number || current instanceof String || current instanceof Boolean) {
      return current.valueOf() as unknown as T;
    }
    if (current instanceof Map) {
      const existingMap = seen.get(current);
      if (existingMap !== undefined) return existingMap as T;
      const copy = new Map();
      seen.set(current, copy);
      for (const [k, v] of current.entries()) {
        copy.set(
          snapshotValueInternal(k, seen, active, activeToJson, depth + 1),
          snapshotValueInternal(v, seen, active, activeToJson, depth + 1),
        );
      }
      return copy as T;
    }
    if (current instanceof Set) {
      const existingSet = seen.get(current);
      if (existingSet !== undefined) return existingSet as T;
      const copy = new Set();
      seen.set(current, copy);
      for (const v of current.values()) {
        copy.add(snapshotValueInternal(v, seen, active, activeToJson, depth + 1));
      }
      return copy as T;
    }

    // Check key-aware toJSON BEFORE consulting `seen` so a shared or self-wrapping
    // instance whose `toJSON(key)` varies by property key matches JSON.stringify.
    let hasCallableToJson = false;
    if (!skipToJson) {
      let toJsonFn: unknown;
      try {
        toJsonFn = (current as { toJSON?: unknown }).toJSON;
      } catch {
        toJsonFn = undefined;
      }
      if (typeof toJsonFn === 'function') {
        hasCallableToJson = true;
        let keySet = activeToJson.get(current);
        if (keySet?.has(propKey)) {
          const existingCycle = seen.get(current);
          if (existingCycle !== undefined) return existingCycle as T;
        } else {
          if (!keySet) {
            keySet = new Set<string>();
            activeToJson.set(current, keySet);
          }
          keySet.add(propKey);
          try {
            const serialized = (toJsonFn as (key: string) => unknown).call(current, propKey);
            if (serialized !== current) {
              // Native JSON.stringify invokes toJSON once per value — snapshot the
              // returned value structurally (`skipToJson = true`).
              return snapshotValueInternal(
                serialized,
                seen,
                active,
                activeToJson,
                depth + 1,
                propKey,
                true,
              ) as T;
            }
          } catch {
            // Fall through to structural snapshot if toJSON throws
          } finally {
            keySet.delete(propKey);
            if (keySet.size === 0) activeToJson.delete(current);
          }
        }
      }
    }

    if (!hasCallableToJson || active.has(current)) {
      const existing = seen.get(current);
      if (existing !== undefined) {
        return existing as T;
      }
    }

    if (Array.isArray(current)) {
      const len = current.length;
      const copy: unknown[] = new Array(len);
      seen.set(current, copy);
      active.add(current);
      try {
        for (let i = 0; i < len; i++) {
          try {
            copy[i] = snapshotValueInternal(
              current[i],
              seen,
              active,
              activeToJson,
              depth + 1,
              String(i),
            );
          } catch {
            copy[i] = '[uncloneable]';
          }
        }
      } finally {
        active.delete(current);
      }
      return copy as T;
    }

    const proto = Object.getPrototypeOf(current);
    const copy: Record<string, unknown> = proto === null ? Object.create(null) : {};
    seen.set(current, copy);
    active.add(current);
    try {
      const keys = Object.keys(current);
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i] as string;
        let propValue: unknown;
        try {
          propValue = (current as Record<string, unknown>)[key];
        } catch {
          setOwnProperty(copy, key, '[uncloneable]');
          continue;
        }
        // Omit an own enumerable `toJSON` function from the structural snapshot so
        // a self-returning `toJSON()` closing over mutable source state cannot alter
        // later JSON.stringify(record.input) calls.
        if (key === 'toJSON' && typeof propValue === 'function') {
          continue;
        }
        setOwnProperty(
          copy,
          key,
          snapshotValueInternal(propValue, seen, active, activeToJson, depth + 1, key),
        );
      }
    } finally {
      active.delete(current);
    }
    return copy as T;
  } catch {
    return '[uncloneable]' as unknown as T;
  }
}

/**
 * Create an independent deep snapshot for explainability records so post-record
 * or in-flight caller mutations (including untouched subtrees shared by
 * copy-on-write redaction) cannot alter stored invocations. Cycle-safe,
 * depth-bounded, and never throws (replacing inaccessible/throwing values with
 * safe placeholders so explainability recording cannot discard a billed AI
 * provider response).
 */
export function snapshotValue<T>(value: T): T {
  return snapshotValueInternal(
    value,
    new WeakMap<object, unknown>(),
    new Set<object>(),
    new Map<object, Set<string>>(),
    0,
  );
}

/** Inputs already copied by `snapshotInput`, so recording them does not copy them again. */
const ownedInputs = new WeakSet<object>();

/** Snapshot an invocation's input before the provider call, ready to be recorded as is. */
export function snapshotInput(input: Record<string, unknown>): Record<string, unknown> {
  const copy = snapshotValue(input);
  if (copy !== null && typeof copy === 'object') ownedInputs.add(copy);
  return copy;
}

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
        input: ownedInputs.has(invocation.input)
          ? invocation.input
          : snapshotValue(invocation.input),
        output: snapshotValue(invocation.output),
        ...(invocation.usage ? { usage: { ...invocation.usage } } : {}),
        ...(invocation.retrievalSources
          ? { retrievalSources: snapshotValue(invocation.retrievalSources) }
          : {}),
        ...(invocation.validation
          ? {
              validation: {
                ...invocation.validation,
                ...(invocation.validation.errors
                  ? { errors: [...invocation.validation.errors] }
                  : {}),
              },
            }
          : {}),
        ...(invocation.securityWarnings
          ? { securityWarnings: [...invocation.securityWarnings] }
          : {}),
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
