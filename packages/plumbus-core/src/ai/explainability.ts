// ── AI Explainability ──
// Record per AI invocation: prompt used, retrieval sources, response metadata, validation results
// Links to audit trail for traceability

import { types as nodeTypes } from 'node:util';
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
    value instanceof Boolean ||
    value instanceof BigInt
  ) {
    return true;
  }
  const tag = Object.prototype.toString.call(value);
  return tag.startsWith('[object Temporal.');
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

const KEYS_DEP = Symbol('readOnceKeysDep');

function isArrayIndex(prop: PropertyKey): boolean {
  if (typeof prop !== 'string') return false;
  const n = Number(prop);
  return Number.isInteger(n) && n >= 0 && n < 0xffffffff && String(n) === prop;
}

interface DepSubscription {
  ownerObj: object;
  cache: Map<PropertyKey, CachedRead>;
  prop: PropertyKey;
  deps: Map<object, Set<PropertyKey>>;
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
  // Fine-grained dependency tracking: maps `(depTarget, depProp)` -> set of
  // `DepSubscription` entries that read it while evaluating a getter, and
  // `ownerSubscriptions` maps `(ownerObj, ownerProp)` -> its active
  // `DepSubscription` so stale subscriptions are detached before re-evaluation
  // or upon invalidation. Propagation is transitive via an iterative worklist.
  const depSubscribers = new WeakMap<object, Map<PropertyKey, Set<DepSubscription>>>();
  const ownerSubscriptions = new WeakMap<object, Map<PropertyKey, DepSubscription>>();
  const activeGetterDeps: Map<object, Set<PropertyKey>>[] = [];

  function recordDepRead(target: object, prop: PropertyKey): void {
    const current = activeGetterDeps[activeGetterDeps.length - 1];
    if (current === undefined) return;
    let props = current.get(target);
    if (props === undefined) {
      props = new Set();
      current.set(target, props);
    }
    props.add(prop);
  }

  function detachSubscription(sub: DepSubscription): void {
    for (const [depTarget, depProps] of sub.deps) {
      const byProp = depSubscribers.get(depTarget);
      if (!byProp) continue;
      for (const dp of depProps) {
        const subs = byProp.get(dp);
        if (!subs) continue;
        subs.delete(sub);
        if (subs.size === 0) {
          byProp.delete(dp);
        }
      }
    }
    const ownerMap = ownerSubscriptions.get(sub.ownerObj);
    if (ownerMap && ownerMap.get(sub.prop) === sub) {
      ownerMap.delete(sub.prop);
    }
  }

  function detachOwnerSubscription(ownerObj: object, ownerProp: PropertyKey): void {
    const ownerMap = ownerSubscriptions.get(ownerObj);
    const existing = ownerMap?.get(ownerProp);
    if (existing) {
      detachSubscription(existing);
    }
  }

  function registerGetterDeps(
    deps: Map<object, Set<PropertyKey>>,
    ownerObj: object,
    ownerCache: Map<PropertyKey, CachedRead>,
    ownerProp: PropertyKey,
  ): void {
    detachOwnerSubscription(ownerObj, ownerProp);
    const entry: DepSubscription = {
      ownerObj,
      cache: ownerCache,
      prop: ownerProp,
      deps,
    };
    let ownerMap = ownerSubscriptions.get(ownerObj);
    if (ownerMap === undefined) {
      ownerMap = new Map();
      ownerSubscriptions.set(ownerObj, ownerMap);
    }
    ownerMap.set(ownerProp, entry);
    for (const [depTarget, depProps] of deps) {
      let byProp = depSubscribers.get(depTarget);
      if (byProp === undefined) {
        byProp = new Map();
        depSubscribers.set(depTarget, byProp);
      }
      for (const dp of depProps) {
        let subs = byProp.get(dp);
        if (subs === undefined) {
          subs = new Set();
          byProp.set(dp, subs);
        }
        subs.add(entry);
      }
    }
  }

  function notifyKeys(startTarget: object, startKeys: PropertyKey[]): void {
    const queue: [object, PropertyKey][] = [];
    for (const key of startKeys) {
      queue.push([startTarget, key]);
    }
    const visited = new Map<object, Set<PropertyKey>>();
    let head = 0;
    while (head < queue.length) {
      const item = queue[head++];
      if (!item) continue;
      const [target, prop] = item;
      let seenProps = visited.get(target);
      if (seenProps === undefined) {
        seenProps = new Set();
        visited.set(target, seenProps);
      }
      if (seenProps.has(prop)) continue;
      seenProps.add(prop);

      const byProp = depSubscribers.get(target);
      if (!byProp) continue;
      const subs = byProp.get(prop);
      if (!subs || subs.size === 0) continue;
      const snapshot = [...subs];
      for (const sub of snapshot) {
        sub.cache.delete(sub.prop);
        detachSubscription(sub);
        queue.push([sub.ownerObj, sub.prop]);
      }
    }
  }

  function notifyDependents(
    target: object,
    prop: PropertyKey,
    isArrTarget: boolean,
    opts?: {
      structureChanged?: boolean;
      prevArrayLength?: number;
      nextArrayLength?: number;
      targetAccessorCache?: Map<PropertyKey, CachedRead>;
    },
  ): void {
    const keysToNotify: PropertyKey[] = [prop];
    if (opts?.structureChanged) {
      keysToNotify.push(KEYS_DEP);
    }
    if (isArrTarget) {
      if (prop === 'length') {
        const prevLen = opts?.prevArrayLength;
        const nextLen = opts?.nextArrayLength;
        if (prevLen !== undefined && nextLen !== undefined && nextLen < prevLen) {
          keysToNotify.push(KEYS_DEP);
          const accCache = opts?.targetAccessorCache;
          if (accCache) {
            for (const key of [...accCache.keys()]) {
              if (isArrayIndex(key) && Number(key) >= nextLen) {
                accCache.delete(key);
                detachOwnerSubscription(target, key);
                keysToNotify.push(key);
              }
            }
          }
          const byProp = depSubscribers.get(target);
          if (byProp) {
            for (const key of byProp.keys()) {
              if (isArrayIndex(key) && Number(key) >= nextLen) {
                keysToNotify.push(key);
              }
            }
          }
        }
      } else if (
        isArrayIndex(prop) &&
        (opts?.prevArrayLength === undefined ||
          opts?.nextArrayLength === undefined ||
          opts.nextArrayLength !== opts.prevArrayLength)
      ) {
        keysToNotify.push('length');
      }
    }
    notifyKeys(target, keysToNotify);
  }

  function getPlainOrArrayInfo(obj: object): { isArr: boolean; proto: object | null } | null {
    if (nodeTypes.isProxy(obj)) return null;
    let proto: object | null;
    try {
      proto = Object.getPrototypeOf(obj);
    } catch {
      return null;
    }
    const isArrObj = Array.isArray(obj);
    if (isArrObj ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) {
      return null;
    }
    return { isArr: isArrObj, proto };
  }

  // Unwrap any read-once proxies held directly or inside newly assigned plain
  // arrays/objects. Computes the exact minimal set of plain containers that
  // MUST be cloned (only those with a non-writable, non-configurable own data
  // property whose value is a read-once proxy, plus any ancestors reaching them
  // through immutable edges). Every other container is unwrapped IN PLACE,
  // preserving object identity, alias sharing, cyclic references, and later
  // caller writes while never invoking getters.
  function unwrapPlainGraph(root: object): object {
    const nodeInfo = new Map<object, { isArr: boolean; proto: object | null }>();
    const immutableParents = new Map<object, Set<object>>();
    const mustClone = new Set<object>();
    let hasAnyProxy = false;

    const visit = (obj: object): void => {
      if (nodeInfo.has(obj)) return;
      const info = getPlainOrArrayInfo(obj);
      if (!info) return;
      nodeInfo.set(obj, info);
      for (const key of Reflect.ownKeys(obj)) {
        if (info.isArr && key === 'length') continue;
        const desc = Reflect.getOwnPropertyDescriptor(obj, key);
        if (!desc || !('value' in desc)) continue;
        const child = desc.value;
        if (child === null || typeof child !== 'object') continue;
        const childObj = child as object;
        const isImmutable = !desc.writable && !desc.configurable;
        if (proxyTargets.has(childObj)) {
          hasAnyProxy = true;
          if (isImmutable) {
            mustClone.add(obj);
          }
          const rawTarget = proxyTargets.get(childObj);
          if (
            rawTarget !== undefined &&
            !nodeTypes.isProxy(rawTarget) &&
            getPlainOrArrayInfo(rawTarget)
          ) {
            if (isImmutable) {
              let parents = immutableParents.get(rawTarget);
              if (!parents) {
                parents = new Set<object>();
                immutableParents.set(rawTarget, parents);
              }
              parents.add(obj);
            }
            visit(rawTarget);
          }
          continue;
        }
        const childInfo = getPlainOrArrayInfo(childObj);
        if (!childInfo) continue;
        if (isImmutable) {
          let parents = immutableParents.get(childObj);
          if (!parents) {
            parents = new Set<object>();
            immutableParents.set(childObj, parents);
          }
          parents.add(obj);
        }
        visit(childObj);
      }
    };

    visit(root);
    if (!hasAnyProxy) return root;

    const queue = [...mustClone];
    for (let i = 0; i < queue.length; i++) {
      const node = queue[i];
      if (!node) continue;
      const parents = immutableParents.get(node);
      if (!parents) continue;
      for (const parent of parents) {
        if (!mustClone.has(parent)) {
          mustClone.add(parent);
          queue.push(parent);
        }
      }
    }

    const clones = new Map<object, object>();
    for (const node of mustClone) {
      const info = nodeInfo.get(node);
      if (!info) continue;
      const clone: object = info.isArr
        ? []
        : info.proto === Object.prototype
          ? {}
          : (Object.create(info.proto) as object);
      clones.set(node, clone);
    }

    const mapChild = (val: unknown): unknown => {
      if (val === null || typeof val !== 'object') return val;
      const childObj = val as object;
      const rawTarget = proxyTargets.get(childObj);
      if (rawTarget !== undefined) return clones.get(rawTarget) ?? rawTarget;
      return clones.get(childObj) ?? val;
    };

    for (const [node, info] of nodeInfo) {
      const clone = clones.get(node);
      if (clone !== undefined) {
        for (const key of Reflect.ownKeys(node)) {
          if (info.isArr && key === 'length') continue;
          const desc = Reflect.getOwnPropertyDescriptor(node, key);
          if (!desc) continue;
          if ('value' in desc) {
            Reflect.defineProperty(clone, key, {
              ...desc,
              value: mapChild(desc.value),
            });
          } else {
            Reflect.defineProperty(clone, key, desc);
          }
        }
        if (info.isArr) {
          const lenDesc = Reflect.getOwnPropertyDescriptor(node, 'length');
          (clone as unknown[]).length = (node as unknown[]).length;
          if (lenDesc && !lenDesc.writable) {
            Reflect.defineProperty(clone, 'length', {
              value: (node as unknown[]).length,
              writable: false,
            });
          }
        }
        if (!Reflect.isExtensible(node)) {
          Reflect.preventExtensions(clone);
        }
      } else {
        for (const key of Reflect.ownKeys(node)) {
          if (info.isArr && key === 'length') continue;
          const desc = Reflect.getOwnPropertyDescriptor(node, key);
          if (!desc || !('value' in desc)) continue;
          const mapped = mapChild(desc.value);
          if (!Object.is(mapped, desc.value) && (desc.writable || desc.configurable)) {
            Reflect.defineProperty(node, key, { ...desc, value: mapped });
          }
        }
      }
    }

    return clones.get(root) ?? root;
  }

  function unwrap<V>(value: V): V {
    if (value === null || typeof value !== 'object') return value;
    const obj = value as unknown as object;
    const direct = proxyTargets.get(obj);
    if (direct !== undefined) return direct as V;
    return unwrapPlainGraph(obj) as V;
  }

  function wrap<V>(value: V): V {
    const kind = classifyWrappableForReadOnce(value);
    if (kind === 'none') return value;
    const obj = value as unknown as object;
    if (proxyTargets.has(obj) || readOnceWrappers.has(obj)) return value;
    const existing = proxies.get(obj);
    if (existing !== undefined) return existing as V;

    let isArr = false;
    let objProto: object | null = Object.prototype;
    try {
      isArr = Array.isArray(obj);
      objProto = Object.getPrototypeOf(obj);
    } catch {
      return value;
    }

    const isUserProxy = nodeTypes.isProxy(obj);
    const makeShadow = (): object =>
      isArr
        ? objProto === Array.prototype
          ? []
          : (Object.setPrototypeOf([], objProto) as object)
        : objProto === Object.prototype
          ? {}
          : (Object.create(objProto) as object);
    const shadow: object = makeShadow();
    const accessorCache = new Map<PropertyKey, CachedRead>();
    const toJsonCache = new Map<unknown, CachedRead>();

    const invalidateInstanceSubscribers = (): void => {
      if (kind !== 'instance') return;
      const keysToNotify = new Set<PropertyKey>([KEYS_DEP]);
      for (const k of accessorCache.keys()) {
        keysToNotify.add(k);
        detachOwnerSubscription(obj, k);
      }
      accessorCache.clear();
      const byProp = depSubscribers.get(obj);
      if (byProp) {
        for (const k of byProp.keys()) {
          keysToNotify.add(k);
        }
      }
      notifyKeys(obj, [...keysToNotify]);
    };

    const invalidateAfterMutation = (
      prop: PropertyKey,
      opts?: { structureChanged?: boolean; prevArrayLength?: number; nextArrayLength?: number },
    ): void => {
      accessorCache.delete(prop);
      detachOwnerSubscription(obj, prop);
      if (
        isArr &&
        prop === 'length' &&
        opts?.prevArrayLength !== undefined &&
        opts?.nextArrayLength !== undefined &&
        opts.nextArrayLength < opts.prevArrayLength
      ) {
        for (const cachedKey of [...accessorCache.keys()]) {
          if (typeof cachedKey === 'string') {
            const idx = Number(cachedKey);
            if (
              Number.isInteger(idx) &&
              idx >= opts.nextArrayLength &&
              idx < opts.prevArrayLength &&
              String(idx) === cachedKey
            ) {
              accessorCache.delete(cachedKey);
              detachOwnerSubscription(obj, cachedKey);
            }
          }
        }
      }
      if (activeGetterDeps.length === 0) {
        if (kind === 'instance') {
          invalidateInstanceSubscribers();
        }
        notifyDependents(obj, prop, isArr, {
          ...opts,
          targetAccessorCache: accessorCache,
        });
      }
    };
    const wrappedMethods = new Map<
      PropertyKey,
      { fn: (...args: unknown[]) => unknown; wrapped: (...args: unknown[]) => unknown }
    >();
    let cachedToJsonWrapper:
      | { fn: (key?: unknown) => unknown; wrapper: (this: unknown, key?: unknown) => unknown }
      | undefined;

    function getMemoizedToJson(fn: (key?: unknown) => unknown) {
      if (cachedToJsonWrapper && cachedToJsonWrapper.fn === fn) {
        return cachedToJsonWrapper.wrapper;
      }
      const wrapper = function (this: unknown, key?: unknown) {
        if (this !== proxy) {
          return fn.call(this, key);
        }
        const hit = toJsonCache.get(key);
        if (hit !== undefined) {
          if (hit.ok) return wrap(hit.value);
          throw hit.error;
        }
        try {
          const thisArg = kind === 'instance' ? obj : getterReceiver;
          const rawResult = fn.call(thisArg, key);
          const result = rawResult === getterReceiver ? obj : rawResult;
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

    function getInstanceMethod(prop: PropertyKey, fn: (...args: unknown[]) => unknown) {
      if (prop === 'constructor') return fn;
      if (
        isArr &&
        prop in Array.prototype &&
        fn === (Array.prototype as unknown as Record<PropertyKey, unknown>)[prop]
      ) {
        return fn;
      }
      let entry = wrappedMethods.get(prop);
      if (!entry || entry.fn !== fn) {
        const wrapped = function (this: unknown, ...args: unknown[]) {
          const targetThis = this === proxy ? obj : this;
          try {
            return fn.apply(targetThis, args);
          } finally {
            if (targetThis === obj && activeGetterDeps.length === 0) {
              invalidateInstanceSubscribers();
            }
          }
        };
        entry = { fn, wrapped };
        wrappedMethods.set(prop, entry);
      }
      return entry.wrapped;
    }

    function wrapForGet(prop: PropertyKey, raw: unknown): unknown {
      if (prop === 'toJSON' && typeof raw === 'function') {
        return getMemoizedToJson(raw as (key?: unknown) => unknown);
      }
      if (kind === 'instance' && typeof raw === 'function') {
        return getInstanceMethod(prop, raw as (...args: unknown[]) => unknown);
      }
      return wrap(raw);
    }

    // For plain non-proxy objects, run getters and `toJSON` with a lightweight
    // receiver backed by its own fresh shadow (`receiverShadow`, distinct from
    // `shadow`). Because `receiverShadow` is not pre-frozen, property reads on
    // frozen parents (e.g. `this.child.tag`) still delegate through `proxy` for
    // read-once caching without violating Proxy invariants; writes/defineProperty
    // /deleteProperty unwrap values onto `obj` and invalidate `accessorCache`
    // while keeping `shadow` unlocked for downstream serialization.
    let proxy: object;
    const receiverShadow: object | undefined =
      kind === 'plain' && !isUserProxy ? makeShadow() : undefined;

    const syncShadowNonExtensible = (targetShadow: object): void => {
      if (Reflect.isExtensible(obj) || !Reflect.isExtensible(targetShadow)) return;
      if (isArr) {
        const lenDesc = Reflect.getOwnPropertyDescriptor(obj, 'length');
        const targetLenDesc = Reflect.getOwnPropertyDescriptor(targetShadow, 'length');
        if (targetLenDesc?.writable) {
          (targetShadow as unknown[]).length = (obj as unknown[]).length;
          if (lenDesc && !lenDesc.writable) {
            Reflect.defineProperty(targetShadow, 'length', {
              value: (obj as unknown[]).length,
              writable: false,
            });
          }
        }
      }
      for (const key of Reflect.ownKeys(obj)) {
        if (isArr && key === 'length') continue;
        if (Reflect.getOwnPropertyDescriptor(targetShadow, key) !== undefined) continue;
        const sourceDesc = Reflect.getOwnPropertyDescriptor(obj, key);
        if (sourceDesc) {
          const mirrored: PropertyDescriptor =
            'value' in sourceDesc
              ? { ...sourceDesc, value: wrapForGet(key, sourceDesc.value) }
              : sourceDesc;
          Reflect.defineProperty(targetShadow, key, mirrored);
        }
      }
      Reflect.preventExtensions(targetShadow);
    };

    const syncReceiverNonExtensible = (): void => {
      if (receiverShadow !== undefined) {
        syncShadowNonExtensible(receiverShadow);
      }
    };

    const pruneShadowKey = (targetShadow: object, key: PropertyKey): void => {
      if (Reflect.isExtensible(targetShadow)) return;
      if (isArr && key === 'length') return;
      if (
        Reflect.getOwnPropertyDescriptor(targetShadow, key) !== undefined &&
        Reflect.getOwnPropertyDescriptor(obj, key) === undefined
      ) {
        Reflect.deleteProperty(targetShadow, key);
      }
    };

    const pruneShadowKeys = (targetShadow: object): void => {
      if (Reflect.isExtensible(targetShadow)) return;
      for (const key of Reflect.ownKeys(targetShadow)) {
        if (isArr && key === 'length') continue;
        if (Reflect.getOwnPropertyDescriptor(obj, key) === undefined) {
          Reflect.deleteProperty(targetShadow, key);
        }
      }
    };

    const getterReceiver: object =
      receiverShadow !== undefined
        ? new Proxy(receiverShadow, {
            get(_t, p) {
              const sd = Reflect.getOwnPropertyDescriptor(receiverShadow, p);
              if (sd && !sd.configurable && 'value' in sd && !sd.writable) {
                recordDepRead(obj, p);
                return sd.value;
              }
              return Reflect.get(proxy, p, proxy);
            },
            set(_t, p, newVal) {
              const unwrapped = unwrap(newVal);
              const own = Reflect.getOwnPropertyDescriptor(obj, p);
              const existed = own !== undefined;
              const prevArrayLength = isArr ? (obj as unknown[]).length : undefined;
              const setReceiver = own && 'value' in own ? obj : getterReceiver;
              const ok = Reflect.set(obj, p, unwrapped, setReceiver);
              const nextArrayLength = isArr ? (obj as unknown[]).length : undefined;
              if (ok) {
                invalidateAfterMutation(p, {
                  structureChanged: !existed,
                  prevArrayLength,
                  nextArrayLength,
                });
                const sd = Reflect.getOwnPropertyDescriptor(receiverShadow, p);
                if (sd && 'value' in sd && sd.writable) {
                  Reflect.defineProperty(receiverShadow, p, {
                    ...sd,
                    value: wrapForGet(p, unwrapped),
                  });
                }
                const outerSd = Reflect.getOwnPropertyDescriptor(shadow, p);
                if (outerSd && 'value' in outerSd && outerSd.writable) {
                  Reflect.defineProperty(shadow, p, {
                    ...outerSd,
                    value: wrapForGet(p, unwrapped),
                  });
                }
              } else if (
                isArr &&
                p === 'length' &&
                prevArrayLength !== undefined &&
                nextArrayLength !== undefined &&
                nextArrayLength < prevArrayLength
              ) {
                invalidateAfterMutation(p, {
                  structureChanged: false,
                  prevArrayLength,
                  nextArrayLength,
                });
              }
              return ok;
            },
            defineProperty(_t, p, desc) {
              const prevDesc = Reflect.getOwnPropertyDescriptor(obj, p);
              const prevArrayLength = isArr ? (obj as unknown[]).length : undefined;
              const sourceDesc: PropertyDescriptor =
                'value' in desc ? { ...desc, value: unwrap(desc.value) } : desc;
              const ok = Reflect.defineProperty(obj, p, sourceDesc);
              const nextArrayLength = isArr ? (obj as unknown[]).length : undefined;
              if (!ok) {
                if (isArr && p === 'length') {
                  if (
                    prevArrayLength !== undefined &&
                    nextArrayLength !== undefined &&
                    nextArrayLength < prevArrayLength
                  ) {
                    invalidateAfterMutation(p, {
                      structureChanged: false,
                      prevArrayLength,
                      nextArrayLength,
                    });
                  }
                  const lenDesc = Reflect.getOwnPropertyDescriptor(obj, 'length');
                  const rsdLen = Reflect.getOwnPropertyDescriptor(receiverShadow, 'length');
                  if (lenDesc && !lenDesc.writable && rsdLen?.writable) {
                    Reflect.defineProperty(receiverShadow, 'length', {
                      value: (obj as unknown[]).length,
                      writable: false,
                    });
                  }
                }
                return false;
              }
              const enumerableChanged =
                prevDesc !== undefined &&
                'enumerable' in desc &&
                desc.enumerable !== prevDesc.enumerable;
              if (
                'value' in desc ||
                'get' in desc ||
                'set' in desc ||
                !prevDesc ||
                enumerableChanged
              ) {
                invalidateAfterMutation(p, {
                  structureChanged: !prevDesc || enumerableChanged,
                  prevArrayLength,
                  nextArrayLength,
                });
              }
              const existingSd = Reflect.getOwnPropertyDescriptor(receiverShadow, p);
              if (
                desc.configurable === false ||
                !Reflect.isExtensible(receiverShadow) ||
                (existingSd !== undefined && !existingSd.configurable)
              ) {
                const fullSource = Reflect.getOwnPropertyDescriptor(obj, p);
                let mirrored: PropertyDescriptor;
                if (isArr && p === 'length') {
                  mirrored = { ...(fullSource ?? sourceDesc), value: (obj as unknown[]).length };
                } else if ('value' in desc) {
                  mirrored = { ...(fullSource ?? sourceDesc), value: desc.value };
                } else if (existingSd !== undefined && 'value' in existingSd) {
                  mirrored = desc;
                } else if (fullSource && 'value' in fullSource) {
                  mirrored = { ...fullSource, value: wrapForGet(p, fullSource.value) };
                } else {
                  mirrored = fullSource ?? sourceDesc;
                }
                Reflect.defineProperty(receiverShadow, p, mirrored);
              }
              return true;
            },
            deleteProperty(_t, p) {
              const existed = Reflect.getOwnPropertyDescriptor(obj, p) !== undefined;
              const ok = Reflect.deleteProperty(obj, p);
              if (ok) {
                if (existed) {
                  invalidateAfterMutation(p, { structureChanged: true });
                }
                Reflect.deleteProperty(receiverShadow, p);
                Reflect.deleteProperty(shadow, p);
              }
              return ok;
            },
            preventExtensions() {
              const ok = Reflect.preventExtensions(obj);
              if (!ok) return false;
              syncReceiverNonExtensible();
              return !Reflect.isExtensible(receiverShadow);
            },
            isExtensible() {
              syncReceiverNonExtensible();
              return Reflect.isExtensible(receiverShadow);
            },
            has(_t, p) {
              recordDepRead(obj, p);
              recordDepRead(obj, KEYS_DEP);
              pruneShadowKey(receiverShadow, p);
              return Reflect.has(obj, p);
            },
            ownKeys() {
              recordDepRead(obj, KEYS_DEP);
              pruneShadowKeys(receiverShadow);
              return Reflect.ownKeys(obj);
            },
            getOwnPropertyDescriptor(_t, p) {
              recordDepRead(obj, p);
              pruneShadowKey(receiverShadow, p);
              const desc = Reflect.getOwnPropertyDescriptor(obj, p);
              if (!desc) {
                if (!Reflect.isExtensible(obj)) syncReceiverNonExtensible();
                return undefined;
              }
              if (!Reflect.isExtensible(obj) && !desc.configurable) {
                syncReceiverNonExtensible();
              }
              const sd = Reflect.getOwnPropertyDescriptor(receiverShadow, p);
              if (isArr && p === 'length') {
                if (desc.writable === false && sd?.writable) {
                  Reflect.defineProperty(receiverShadow, 'length', {
                    value: (obj as unknown[]).length,
                    writable: false,
                  });
                }
                return {
                  value: (obj as unknown[]).length,
                  writable: desc.writable === false ? false : (sd?.writable ?? true),
                  enumerable: false,
                  configurable: false,
                };
              }
              if (sd && !sd.configurable) {
                return sd;
              }
              if (!('value' in desc)) {
                return {
                  enumerable: desc.enumerable ?? false,
                  configurable: true,
                  get: desc.get,
                  set: desc.set,
                };
              }
              return {
                enumerable: desc.enumerable ?? false,
                configurable: true,
                writable: desc.writable ?? true,
                value: wrapForGet(p, desc.value),
              };
            },
            getPrototypeOf() {
              return objProto;
            },
          })
        : obj;

    proxy = new Proxy(shadow, {
      get(_target, prop) {
        recordDepRead(obj, prop);
        const ownDesc = isUserProxy ? undefined : Reflect.getOwnPropertyDescriptor(obj, prop);
        let raw: unknown;
        if (ownDesc && 'value' in ownDesc) {
          raw = ownDesc.value;
        } else {
          let cached = accessorCache.get(prop);
          if (cached === undefined) {
            const hadOwnBefore =
              !isUserProxy && Reflect.getOwnPropertyDescriptor(obj, prop) !== undefined;
            const deps = new Map<object, Set<PropertyKey>>();
            activeGetterDeps.push(deps);
            try {
              const val = Reflect.get(obj, prop, getterReceiver);
              cached = { ok: true, value: val };
            } catch (error) {
              cached = { ok: false, error };
            } finally {
              activeGetterDeps.pop();
            }
            // Do not re-populate an own property that deleted itself during evaluation
            // (e.g. a self-truncating array index getter or self-deleting own `toString`),
            // while never calling `Reflect.has` (which would invoke inherited Proxy `has` traps).
            const deletedOwn =
              hadOwnBefore && Reflect.getOwnPropertyDescriptor(obj, prop) === undefined;
            if (!deletedOwn) {
              accessorCache.set(prop, cached);
              if (deps.size > 0) {
                registerGetterDeps(deps, obj, accessorCache, prop);
              }
            }
          }
          if (!cached.ok) throw cached.error;
          raw = cached.value;
        }

        const shadowDesc = Reflect.getOwnPropertyDescriptor(shadow, prop);
        if (
          shadowDesc &&
          !shadowDesc.configurable &&
          !shadowDesc.writable &&
          'value' in shadowDesc
        ) {
          return shadowDesc.value;
        }
        return wrapForGet(prop, raw);
      },
      set(_target, prop, newVal) {
        const unwrapped = unwrap(newVal);
        const own = Reflect.getOwnPropertyDescriptor(obj, prop);
        const existed = own !== undefined;
        const prevArrayLength = isArr ? (obj as unknown[]).length : undefined;
        const setReceiver = own && 'value' in own ? obj : getterReceiver;
        const ok = Reflect.set(obj, prop, unwrapped, setReceiver);
        const nextArrayLength = isArr ? (obj as unknown[]).length : undefined;
        if (ok) {
          invalidateAfterMutation(prop, {
            structureChanged: !existed,
            prevArrayLength,
            nextArrayLength,
          });
          const shadowDesc = Reflect.getOwnPropertyDescriptor(shadow, prop);
          if (shadowDesc && 'value' in shadowDesc && shadowDesc.writable) {
            Reflect.defineProperty(shadow, prop, {
              ...shadowDesc,
              value: wrapForGet(prop, unwrapped),
            });
          }
          if (receiverShadow !== undefined) {
            const rsd = Reflect.getOwnPropertyDescriptor(receiverShadow, prop);
            if (rsd && 'value' in rsd && rsd.writable) {
              Reflect.defineProperty(receiverShadow, prop, {
                ...rsd,
                value: wrapForGet(prop, unwrapped),
              });
            }
          }
        } else if (
          isArr &&
          prop === 'length' &&
          prevArrayLength !== undefined &&
          nextArrayLength !== undefined &&
          nextArrayLength < prevArrayLength
        ) {
          invalidateAfterMutation(prop, {
            structureChanged: false,
            prevArrayLength,
            nextArrayLength,
          });
        }
        return ok;
      },
      defineProperty(_target, prop, desc) {
        const prevDesc = Reflect.getOwnPropertyDescriptor(obj, prop);
        const prevArrayLength = isArr ? (obj as unknown[]).length : undefined;
        const sourceDesc: PropertyDescriptor =
          'value' in desc ? { ...desc, value: unwrap(desc.value) } : desc;
        const ok = Reflect.defineProperty(obj, prop, sourceDesc);
        const nextArrayLength = isArr ? (obj as unknown[]).length : undefined;
        if (!ok) {
          if (isArr && prop === 'length') {
            if (
              prevArrayLength !== undefined &&
              nextArrayLength !== undefined &&
              nextArrayLength < prevArrayLength
            ) {
              invalidateAfterMutation(prop, {
                structureChanged: false,
                prevArrayLength,
                nextArrayLength,
              });
            }
            const lenDesc = Reflect.getOwnPropertyDescriptor(obj, 'length');
            const sdLen = Reflect.getOwnPropertyDescriptor(shadow, 'length');
            if (lenDesc && !lenDesc.writable && sdLen?.writable) {
              Reflect.defineProperty(shadow, 'length', {
                value: (obj as unknown[]).length,
                writable: false,
              });
            }
          }
          return false;
        }
        const enumerableChanged =
          prevDesc !== undefined && 'enumerable' in desc && desc.enumerable !== prevDesc.enumerable;
        // Only invalidate cached accessor reads when the descriptor actually
        // replaces the value/accessor or alters own-key structure; freezing/sealing
        // (`configurable: false`) leaves an unchanged getter's cached read intact.
        if ('value' in desc || 'get' in desc || 'set' in desc || !prevDesc || enumerableChanged) {
          invalidateAfterMutation(prop, {
            structureChanged: !prevDesc || enumerableChanged,
            prevArrayLength,
            nextArrayLength,
          });
        }

        const existingShadowDesc = Reflect.getOwnPropertyDescriptor(shadow, prop);
        if (
          desc.configurable === false ||
          !Reflect.isExtensible(shadow) ||
          (existingShadowDesc !== undefined && !existingShadowDesc.configurable)
        ) {
          const fullSource = Reflect.getOwnPropertyDescriptor(obj, prop);
          let shadowDesc: PropertyDescriptor;
          if (isArr && prop === 'length') {
            shadowDesc = { ...(fullSource ?? sourceDesc), value: (obj as unknown[]).length };
          } else if ('value' in desc) {
            shadowDesc = { ...(fullSource ?? sourceDesc), value: desc.value };
          } else if (existingShadowDesc !== undefined && 'value' in existingShadowDesc) {
            shadowDesc = desc;
          } else if (fullSource && 'value' in fullSource) {
            shadowDesc = { ...fullSource, value: wrapForGet(prop, fullSource.value) };
          } else {
            shadowDesc = fullSource ?? sourceDesc;
          }
          Reflect.defineProperty(shadow, prop, shadowDesc);
        }
        return true;
      },
      deleteProperty(_target, prop) {
        const existed = Reflect.getOwnPropertyDescriptor(obj, prop) !== undefined;
        const ok = Reflect.deleteProperty(obj, prop);
        if (ok) {
          if (existed) {
            invalidateAfterMutation(prop, { structureChanged: true });
          }
          Reflect.deleteProperty(shadow, prop);
          if (receiverShadow !== undefined) {
            Reflect.deleteProperty(receiverShadow, prop);
          }
        }
        return ok;
      },
      preventExtensions() {
        const ok = Reflect.preventExtensions(obj);
        if (!ok) return false;
        syncShadowNonExtensible(shadow);
        return !Reflect.isExtensible(shadow);
      },
      isExtensible() {
        syncShadowNonExtensible(shadow);
        return Reflect.isExtensible(shadow);
      },
      has(_target, prop) {
        recordDepRead(obj, prop);
        recordDepRead(obj, KEYS_DEP);
        pruneShadowKey(shadow, prop);
        return Reflect.has(obj, prop);
      },
      ownKeys() {
        recordDepRead(obj, KEYS_DEP);
        pruneShadowKeys(shadow);
        return Reflect.ownKeys(obj);
      },
      getOwnPropertyDescriptor(_target, prop) {
        recordDepRead(obj, prop);
        pruneShadowKey(shadow, prop);
        const desc = Reflect.getOwnPropertyDescriptor(obj, prop);
        if (!desc) {
          if (!Reflect.isExtensible(obj)) syncShadowNonExtensible(shadow);
          return undefined;
        }
        if (!Reflect.isExtensible(obj) && !desc.configurable) {
          syncShadowNonExtensible(shadow);
        }
        const shadowDesc = Reflect.getOwnPropertyDescriptor(shadow, prop);
        if (isArr && prop === 'length') {
          if (desc.writable === false && shadowDesc?.writable) {
            Reflect.defineProperty(shadow, 'length', {
              value: (obj as unknown[]).length,
              writable: false,
            });
          }
          return {
            value: (obj as unknown[]).length,
            writable: desc.writable === false ? false : (shadowDesc?.writable ?? true),
            enumerable: false,
            configurable: false,
          };
        }
        if (shadowDesc && !shadowDesc.configurable) {
          return shadowDesc;
        }
        if ('value' in desc) {
          return {
            value: wrapForGet(prop, desc.value),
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
    if (getterReceiver !== obj) {
      proxyTargets.set(getterReceiver, obj);
    }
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
  active: Set<object>,
  activeToJson: Map<object, Set<string>>,
  depth: number,
  activeWrap?: ReadOnceWrap,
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
    const wrap = activeWrap ?? readOnceWrappers.get(value);
    const current = (wrap ? wrap(value) : value) as object;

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
          snapshotValueInternal(k, seen, active, activeToJson, depth + 1, wrap),
          snapshotValueInternal(v, seen, active, activeToJson, depth + 1, wrap),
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
        copy.add(snapshotValueInternal(v, seen, active, activeToJson, depth + 1, wrap));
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
            if (serialized !== current && serialized !== value) {
              // Native JSON.stringify invokes toJSON once per value — snapshot the
              // returned value structurally (`skipToJson = true`).
              return snapshotValueInternal(
                serialized,
                seen,
                active,
                activeToJson,
                depth + 1,
                wrap,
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
              wrap,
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
          snapshotValueInternal(propValue, seen, active, activeToJson, depth + 1, wrap, key),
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
  return snapshotValueInternal(
    value,
    seen,
    new Set<object>(),
    new Map<object, Set<string>>(),
    depth,
    initialWrap,
  );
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
