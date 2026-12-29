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

function isBuiltinExotic(value: object): boolean {
  if (isRawJSONValue(value)) return true;
  if (
    value instanceof Date ||
    value instanceof RegExp ||
    value instanceof Map ||
    value instanceof Set ||
    value instanceof WeakMap ||
    value instanceof WeakSet ||
    value instanceof Promise ||
    value instanceof Error ||
    value instanceof URL ||
    value instanceof ArrayBuffer ||
    (typeof SharedArrayBuffer === 'function' && value instanceof SharedArrayBuffer) ||
    ArrayBuffer.isView(value) ||
    value instanceof String ||
    value instanceof Number ||
    value instanceof Boolean
  ) {
    return true;
  }
  const tag = Object.prototype.toString.call(value);
  return tag !== '[object Object]' && tag !== '[object Array]';
}

function classifyWrappableForReadOnce(value: unknown): 'plain' | 'instance' | 'none' {
  if (value === null || typeof value !== 'object') return 'none';
  try {
    if (isBuiltinExotic(value)) return 'none';
    const isArr = Array.isArray(value);
    const proto = Object.getPrototypeOf(value);
    if (isArr) {
      return proto === Array.prototype ? 'plain' : 'instance';
    }
    return proto === Object.prototype || proto === null ? 'plain' : 'instance';
  } catch {
    return 'none';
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
    const kind = classifyWrappableForReadOnce(value);
    if (kind === 'none') return value;
    const obj = value as unknown as object;
    if (proxyTargets.has(obj) || readOnceWrappers.has(obj)) return value;
    const existing = proxies.get(obj);
    if (existing !== undefined) return existing as V;

    let isArr = false;
    try {
      isArr = Array.isArray(obj);
    } catch {
      return value;
    }

    const shadow: object = isArr ? [] : {};
    const propCache = new Map<PropertyKey, CachedRead>();
    const toJsonCache = new Map<unknown, CachedRead>();
    const boundMethods = new Map<PropertyKey, { fn: unknown; bound: unknown }>();
    let cachedToJsonWrapper: { fn: unknown; wrapper: (key?: unknown) => unknown } | undefined;

    function getMemoizedToJson(fn: (key?: unknown) => unknown, thisArg: unknown) {
      if (cachedToJsonWrapper && cachedToJsonWrapper.fn === fn) {
        return cachedToJsonWrapper.wrapper;
      }
      const wrapper = (key?: unknown) => {
        const hit = toJsonCache.get(key);
        if (hit !== undefined) {
          if (hit.ok) return wrap(hit.value);
          throw hit.error;
        }
        try {
          const result = fn.call(thisArg, key);
          toJsonCache.set(key, { ok: true, value: result });
          return wrap(result);
        } catch (error) {
          toJsonCache.set(key, { ok: false, error });
          throw error;
        }
      };
      cachedToJsonWrapper = { fn, wrapper };
      return wrapper;
    }

    const proxy = new Proxy(shadow, {
      get(_target, prop, receiver) {
        let cached = propCache.get(prop);
        if (cached === undefined) {
          try {
            const val = Reflect.get(obj, prop, kind === 'instance' ? obj : receiver);
            cached = { ok: true, value: val };
          } catch (error) {
            cached = { ok: false, error };
          }
          propCache.set(prop, cached);
        }
        if (!cached.ok) throw cached.error;

        const shadowDesc = Reflect.getOwnPropertyDescriptor(shadow, prop);
        if (
          shadowDesc &&
          !shadowDesc.configurable &&
          !shadowDesc.writable &&
          'value' in shadowDesc
        ) {
          return shadowDesc.value;
        }

        const raw = cached.value;
        if (prop === 'toJSON' && typeof raw === 'function') {
          return getMemoizedToJson(
            raw as (key?: unknown) => unknown,
            kind === 'instance' ? obj : proxy,
          );
        }
        if (kind === 'instance' && typeof raw === 'function') {
          let entry = boundMethods.get(prop);
          if (!entry || entry.fn !== raw) {
            entry = { fn: raw, bound: (raw as (...args: unknown[]) => unknown).bind(obj) };
            boundMethods.set(prop, entry);
          }
          return entry.bound;
        }
        return wrap(raw);
      },
      set(_target, prop, newVal, receiver) {
        const rawVal = unwrap(newVal);
        const ok = Reflect.set(obj, prop, rawVal, kind === 'instance' ? obj : receiver);
        if (ok) {
          const desc = Reflect.getOwnPropertyDescriptor(obj, prop);
          if (desc && !('value' in desc)) {
            propCache.delete(prop);
          } else if (desc && 'value' in desc) {
            propCache.set(prop, { ok: true, value: desc.value });
          }
        }
        return ok;
      },
      defineProperty(_target, prop, desc) {
        const sourceDesc: PropertyDescriptor =
          'value' in desc ? { ...desc, value: unwrap(desc.value) } : desc;
        const ok = Reflect.defineProperty(obj, prop, sourceDesc);
        if (!ok) return false;

        if ('value' in sourceDesc) {
          propCache.set(prop, { ok: true, value: sourceDesc.value });
        } else if ('get' in sourceDesc || 'set' in sourceDesc) {
          propCache.delete(prop);
        }

        if (isArr) {
          if (prop === 'length') {
            const newLen = (obj as unknown[]).length;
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
          !Reflect.isExtensible(shadow) ||
          (existingShadowDesc !== undefined && !existingShadowDesc.configurable)
        ) {
          const fullSource = Reflect.getOwnPropertyDescriptor(obj, prop);
          const shadowDesc: PropertyDescriptor =
            isArr && prop === 'length'
              ? { ...(fullSource ?? sourceDesc), value: (obj as unknown[]).length }
              : 'value' in desc
                ? { ...(fullSource ?? sourceDesc), value: desc.value }
                : (fullSource ?? sourceDesc);
          Reflect.defineProperty(shadow, prop, shadowDesc);
        }
        return true;
      },
      deleteProperty(_target, prop) {
        const ok = Reflect.deleteProperty(obj, prop);
        if (ok) {
          propCache.delete(prop);
          Reflect.deleteProperty(shadow, prop);
        }
        return ok;
      },
      preventExtensions() {
        const ok = Reflect.preventExtensions(obj);
        if (!ok) return false;
        if (isArr) {
          (shadow as unknown[]).length = (obj as unknown[]).length;
        }
        for (const key of Reflect.ownKeys(obj)) {
          if (isArr && key === 'length') continue;
          if (Reflect.getOwnPropertyDescriptor(shadow, key) !== undefined) continue;
          const sourceDesc = Reflect.getOwnPropertyDescriptor(obj, key);
          if (sourceDesc) {
            Reflect.defineProperty(shadow, key, sourceDesc);
          }
        }
        return Reflect.preventExtensions(shadow);
      },
      isExtensible() {
        return Reflect.isExtensible(shadow);
      },
      has(_target, prop) {
        return Reflect.has(obj, prop);
      },
      ownKeys() {
        return Reflect.ownKeys(obj);
      },
      getOwnPropertyDescriptor(_target, prop) {
        const desc = Reflect.getOwnPropertyDescriptor(obj, prop);
        if (!desc) return undefined;
        const shadowDesc = Reflect.getOwnPropertyDescriptor(shadow, prop);
        if (isArr && prop === 'length') {
          const cachedLen = propCache.get('length');
          const len =
            cachedLen?.ok && typeof cachedLen.value === 'number'
              ? cachedLen.value
              : (obj as unknown[]).length;
          return {
            value: len,
            writable: shadowDesc?.writable ?? desc.writable ?? true,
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
            writable: desc.writable ?? true,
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
        return Reflect.getPrototypeOf(obj);
      },
    });

    proxies.set(obj, proxy);
    proxyTargets.set(proxy, obj);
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
  propKey = '',
): T {
  try {
    if (value === null || typeof value !== 'object') {
      return value;
    }
    if (isRawJSONValue(value)) {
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
    if (current instanceof Number || current instanceof String || current instanceof Boolean) {
      return current.valueOf() as unknown as T;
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

    let toJsonFn: unknown;
    try {
      toJsonFn = (current as { toJSON?: unknown }).toJSON;
    } catch {
      toJsonFn = undefined;
    }
    if (typeof toJsonFn === 'function') {
      try {
        const serialized = (toJsonFn as (key: string) => unknown).call(current, propKey);
        if (serialized !== current && serialized !== value) {
          return snapshotValueInternal(serialized, seen, depth + 1, wrap, propKey) as T;
        }
      } catch {
        // Fall through to structural snapshot if toJSON throws
      }
    }

    if (Array.isArray(current)) {
      const len = current.length;
      const copy: unknown[] = new Array(len);
      seen.set(current, copy);
      for (let i = 0; i < len; i++) {
        try {
          copy[i] = snapshotValueInternal(current[i], seen, depth + 1, wrap, String(i));
        } catch {
          copy[i] = '[uncloneable]';
        }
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
      setOwnProperty(copy, key, snapshotValueInternal(propValue, seen, depth + 1, wrap, key));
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
