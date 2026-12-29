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
type ReadOnceWrap = <V>(value: V) => V;

const readOnceWrappers = new WeakMap<object, ReadOnceWrap>();

function isRawJSONValue(value: unknown): boolean {
  const jsonWithRaw = JSON as typeof JSON & { isRawJSON?: (v: unknown) => boolean };
  return typeof jsonWithRaw.isRawJSON === 'function' && jsonWithRaw.isRawJSON(value);
}

function isWrappableForReadOnce(value: unknown): value is object {
  if (value === null || typeof value !== 'object') return false;
  try {
    if (isRawJSONValue(value)) return false;
    if (Array.isArray(value)) return true;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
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
  const proxyTargets = new WeakMap<object, object>();

  function unwrap<V>(value: V): V {
    if (value !== null && typeof value === 'object') {
      const target = proxyTargets.get(value);
      if (target !== undefined) return target as V;
    }
    return value;
  }

  function wrap<V>(value: V): V {
    if (!isWrappableForReadOnce(value)) return value;
    if (proxyTargets.has(value) || readOnceWrappers.has(value)) return value;
    const existing = proxies.get(value);
    if (existing !== undefined) return existing as V;

    let isArr = false;
    try {
      isArr = Array.isArray(value);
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
          const val = Reflect.get(value, prop, receiver);
          propCache.set(prop, { ok: true, value: val });
          return wrap(val);
        } catch (error) {
          propCache.set(prop, { ok: false, error });
          throw error;
        }
      },
      set(_target, prop, newVal, receiver) {
        const rawVal = unwrap(newVal);
        const ok = Reflect.set(value, prop, rawVal, receiver);
        if (ok) {
          const desc = Reflect.getOwnPropertyDescriptor(value, prop);
          if (desc && !('value' in desc)) {
            propCache.delete(prop);
          }
        }
        return ok;
      },
      defineProperty(_target, prop, desc) {
        const sourceDesc: PropertyDescriptor =
          'value' in desc ? { ...desc, value: unwrap(desc.value) } : desc;
        const ok = Reflect.defineProperty(value, prop, sourceDesc);
        if (!ok) return false;

        if ('value' in sourceDesc) {
          propCache.set(prop, { ok: true, value: sourceDesc.value });
        } else if ('get' in sourceDesc || 'set' in sourceDesc) {
          propCache.delete(prop);
        }

        if (isArr) {
          if (prop === 'length') {
            const newLen = (value as unknown[]).length;
            propCache.set('length', { ok: true, value: newLen });
            for (const k of propCache.keys()) {
              if (typeof k === 'string') {
                const idx = Number(k);
                if (Number.isInteger(idx) && idx >= newLen && String(idx) === k) {
                  propCache.delete(k);
                }
              }
            }
          } else {
            propCache.delete('length');
          }
        }

        const existingShadowDesc = Reflect.getOwnPropertyDescriptor(shadow, prop);
        if (
          desc.configurable === false ||
          (existingShadowDesc !== undefined && !existingShadowDesc.configurable)
        ) {
          const shadowDesc: PropertyDescriptor =
            isArr && prop === 'length'
              ? { ...sourceDesc, value: (value as unknown[]).length }
              : 'value' in sourceDesc
                ? { ...sourceDesc, value: wrap(sourceDesc.value) }
                : sourceDesc;
          Reflect.defineProperty(shadow, prop, shadowDesc);
        }
        return true;
      },
      deleteProperty(_target, prop) {
        const ok = Reflect.deleteProperty(value, prop);
        if (ok) {
          propCache.delete(prop);
        }
        return ok;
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
        const shadowDesc = Reflect.getOwnPropertyDescriptor(shadow, prop);
        if (isArr && prop === 'length') {
          const cachedLen = propCache.get('length');
          const len =
            cachedLen?.ok && typeof cachedLen.value === 'number'
              ? cachedLen.value
              : (value as unknown[]).length;
          return {
            value: len,
            writable: shadowDesc?.writable ?? true,
            enumerable: false,
            configurable: false,
          };
        }
        if (shadowDesc && !shadowDesc.configurable) {
          return shadowDesc;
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
    proxyTargets.set(proxy, value);
    readOnceWrappers.set(proxy, wrap);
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

function snapshotValueInternal<T>(
  value: T,
  seen: WeakMap<object, unknown>,
  depth: number,
  activeWrap?: ReadOnceWrap,
): T {
  try {
    if (value === null || typeof value !== 'object') {
      return value;
    }
    const wrap = activeWrap ?? readOnceWrappers.get(value);
    const current = (wrap ? wrap(value) : value) as object;

    const existing = seen.get(current);
    if (existing !== undefined) {
      return existing as T;
    }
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
    if (Array.isArray(current)) {
      const len = current.length;
      const copy: unknown[] = new Array(len);
      seen.set(current, copy);
      for (let i = 0; i < len; i++) {
        try {
          copy[i] = snapshotValueInternal(current[i], seen, depth + 1, wrap);
        } catch {
          copy[i] = '[uncloneable]';
        }
      }
      return copy as T;
    }
    if (current instanceof Map) {
      const copy = new Map();
      seen.set(current, copy);
      for (const [k, v] of current.entries()) {
        copy.set(
          snapshotValueInternal(k, seen, depth + 1, wrap),
          snapshotValueInternal(v, seen, depth + 1, wrap),
        );
      }
      return copy as T;
    }
    if (current instanceof Set) {
      const copy = new Set();
      seen.set(current, copy);
      for (const v of current.values()) {
        copy.add(snapshotValueInternal(v, seen, depth + 1, wrap));
      }
      return copy as T;
    }

    const proto = Object.getPrototypeOf(current);
    const copy: Record<string, unknown> = proto === null ? Object.create(null) : {};
    seen.set(current, copy);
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
      setOwnProperty(copy, key, snapshotValueInternal(propValue, seen, depth + 1, wrap));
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
export function snapshotValue<T>(
  value: T,
  seen = new WeakMap<object, unknown>(),
  depth = 0,
  readOnceSource?: unknown,
): T {
  const initialWrap =
    readOnceSource !== null && typeof readOnceSource === 'object'
      ? readOnceWrappers.get(readOnceSource)
      : undefined;
  return snapshotValueInternal(value, seen, depth, initialWrap);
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
