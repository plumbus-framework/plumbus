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

type CachedRead = { ok: true; value: unknown } | { ok: false; error: unknown };

function isWrappableForReadOnce(value: unknown): value is object {
  if (value === null || typeof value !== 'object') return false;
  try {
    if (
      value instanceof Date ||
      value instanceof RegExp ||
      value instanceof Error ||
      value instanceof URL ||
      value instanceof Map ||
      value instanceof Set ||
      value instanceof WeakMap ||
      value instanceof WeakSet ||
      value instanceof Promise ||
      value instanceof ArrayBuffer ||
      ArrayBuffer.isView(value) ||
      (typeof Buffer !== 'undefined' && Buffer.isBuffer(value))
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Wrap an input object graph in a lazy read-once caching view so security
 * scanning, prompt serialization, and explainability snapshotting share a
 * single invocation of each getter and observe identical values without
 * altering JSON serialization, Zod validation, or error semantics.
 */
export function createReadOnceView<T>(root: T): T {
  const proxies = new WeakMap<object, object>();
  const createdProxies = new WeakSet<object>();

  function wrap<V>(value: V): V {
    if (!isWrappableForReadOnce(value)) return value;
    if (createdProxies.has(value)) return value;
    const existing = proxies.get(value);
    if (existing !== undefined) return existing as V;

    let isArr = false;
    let useProxyReceiver = false;
    try {
      isArr = Array.isArray(value);
      const proto = Object.getPrototypeOf(value);
      useProxyReceiver = isArr || proto === Object.prototype || proto === null;
    } catch {
      return value;
    }

    const shadow: object = isArr ? [] : {};
    const propCache = new Map<PropertyKey, CachedRead>();

    const proxy = new Proxy(shadow, {
      get(_target, prop, receiver) {
        const cached = propCache.get(prop);
        if (cached !== undefined) {
          if (cached.ok) return wrap(cached.value);
          throw cached.error;
        }
        try {
          const val = Reflect.get(value, prop, useProxyReceiver ? receiver : value);
          propCache.set(prop, { ok: true, value: val });
          return wrap(val);
        } catch (error) {
          propCache.set(prop, { ok: false, error });
          throw error;
        }
      },
      has(_target, prop) {
        return Reflect.has(value, prop);
      },
      ownKeys() {
        return Reflect.ownKeys(value);
      },
      getOwnPropertyDescriptor(_target, prop) {
        const desc = Reflect.getOwnPropertyDescriptor(value, prop);
        if (!desc) return undefined;
        if (isArr && prop === 'length') {
          const cachedLen = propCache.get('length');
          const len =
            cachedLen?.ok && typeof cachedLen.value === 'number'
              ? cachedLen.value
              : (value as unknown[]).length;
          return {
            value: len,
            writable: true,
            enumerable: false,
            configurable: false,
          };
        }
        if ('value' in desc) {
          return {
            value: wrap(desc.value),
            writable: true,
            enumerable: desc.enumerable,
            configurable: true,
          };
        }
        return {
          get: desc.get,
          set: desc.set,
          enumerable: desc.enumerable,
          configurable: true,
        };
      },
      getPrototypeOf() {
        return Reflect.getPrototypeOf(value);
      },
    });

    proxies.set(value, proxy);
    createdProxies.add(proxy);
    return proxy as V;
  }

  return wrap(root);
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

/**
 * Create an independent deep snapshot for explainability records so post-record
 * or in-flight caller mutations (including untouched subtrees shared by
 * copy-on-write redaction) cannot alter stored invocations. Cycle-safe,
 * depth-bounded, and never throws (replacing inaccessible/throwing values with
 * safe placeholders so explainability recording cannot discard a billed AI
 * provider response).
 */
export function snapshotValue<T>(value: T, seen = new WeakMap<object, unknown>(), depth = 0): T {
  try {
    if (value === null || typeof value !== 'object') {
      return value;
    }
    const existing = seen.get(value);
    if (existing !== undefined) {
      return existing as T;
    }
    if (depth >= MAX_SNAPSHOT_DEPTH) {
      return '[max depth]' as unknown as T;
    }
    if (value instanceof Date) {
      return new Date(value.getTime()) as T;
    }
    if (value instanceof RegExp) {
      return new RegExp(value.source, value.flags) as T;
    }
    if (value instanceof Error) {
      const errCopy: Record<string, unknown> = {
        name: value.name,
        message: value.message,
      };
      seen.set(value, errCopy);
      return errCopy as T;
    }
    if (value instanceof URL) {
      return value.href as unknown as T;
    }
    if (typeof Buffer !== 'undefined' && Buffer.isBuffer(value)) {
      return Buffer.from(value) as T;
    }
    if (ArrayBuffer.isView(value)) {
      if (value instanceof DataView) {
        return new DataView(
          value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength),
        ) as T;
      }
      return (value as unknown as Uint8Array).slice() as T;
    }
    if (value instanceof ArrayBuffer) {
      return value.slice(0) as T;
    }
    if (Array.isArray(value)) {
      const len = value.length;
      const copy: unknown[] = new Array(len);
      seen.set(value, copy);
      for (let i = 0; i < len; i++) {
        try {
          copy[i] = snapshotValue(value[i], seen, depth + 1);
        } catch {
          copy[i] = '[uncloneable]';
        }
      }
      return copy as T;
    }
    if (value instanceof Map) {
      const copy = new Map();
      seen.set(value, copy);
      for (const [k, v] of value.entries()) {
        copy.set(snapshotValue(k, seen, depth + 1), snapshotValue(v, seen, depth + 1));
      }
      return copy as T;
    }
    if (value instanceof Set) {
      const copy = new Set();
      seen.set(value, copy);
      for (const v of value.values()) {
        copy.add(snapshotValue(v, seen, depth + 1));
      }
      return copy as T;
    }

    const proto = Object.getPrototypeOf(value);
    const copy: Record<string, unknown> = proto === null ? Object.create(null) : {};
    seen.set(value, copy);
    const keys = Object.keys(value);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i] as string;
      let propValue: unknown;
      try {
        propValue = (value as Record<string, unknown>)[key];
      } catch {
        setOwnProperty(copy, key, '[uncloneable]');
        continue;
      }
      setOwnProperty(copy, key, snapshotValue(propValue, seen, depth + 1));
    }
    return copy as T;
  } catch {
    return '[uncloneable]' as unknown as T;
  }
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
        input: snapshotValue(invocation.input),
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
