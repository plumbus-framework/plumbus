import type { McpToolDefinition } from '@plumbus/core/mcp';
import { describe, expect, it } from 'vitest';
import { cloneToolDefinition } from '../registry-cache.js';

function makeDefinition(value: unknown): McpToolDefinition {
  return {
    name: 'cloner',
    description: 'Cloner fixture',
    inputSchema: { type: 'object', properties: { field: { default: value } } },
    annotations: {},
  } as unknown as McpToolDefinition;
}

function fieldDefault(def: McpToolDefinition): unknown {
  return (def.inputSchema.properties as { field: { default: unknown } }).field.default;
}

/** Clone `value` as a schema default, checking the clone serializes exactly like the source. */
function cloneDefault<T>(value: T): T {
  const def = makeDefinition(value);
  const cloned = cloneToolDefinition(def);
  expect(JSON.stringify(cloned)).toBe(JSON.stringify(def));
  return fieldDefault(cloned) as T;
}

describe('schema cloner: shadowed and imitated built-ins', () => {
  it('clones Map/Set whose iteration methods are shadowed by own properties', () => {
    const map = Object.assign(new Map([['k', { v: 1 }]]), { entries: [1, 2], forEach: 'x' });
    const set = Object.assign(new Set([{ v: 1 }]), { values: { a: 1 } });

    const clonedMap = cloneDefault(map);
    const clonedSet = cloneDefault(set);

    expect(clonedMap).toBeInstanceOf(Map);
    expect(clonedMap.entries).toEqual([1, 2]);
    expect(clonedMap.entries).not.toBe(map.entries);
    expect(clonedMap.get('k')).toEqual({ v: 1 });
    expect(clonedMap.get('k')).not.toBe(map.get('k'));
    expect(clonedSet).toBeInstanceOf(Set);
    expect(clonedSet.values).toEqual({ a: 1 });
    expect(clonedSet.values).not.toBe(set.values);
  });

  it('copies own properties that shadow getter-only prototype properties', () => {
    class SizedMap extends Map<string, number> {
      override size = 7;
    }
    class SizedSet extends Set<number> {
      override size = 8;
    }
    const regex = /a/g;
    Object.defineProperty(regex, 'source', { value: { own: true }, enumerable: true });
    const bytes = new Uint8Array([1, 2]);
    Object.defineProperty(bytes, 'byteLength', { value: 'shadowed', enumerable: true });
    const buffer = new ArrayBuffer(4);
    Object.defineProperty(buffer, 'byteLength', { value: 99, enumerable: true });

    const clonedMap = cloneDefault(new SizedMap([['a', 1]]));
    expect(Object.getOwnPropertyDescriptor(clonedMap, 'size')).toEqual({
      value: 7,
      writable: true,
      enumerable: true,
      configurable: true,
    });
    expect(clonedMap.get('a')).toBe(1);
    expect(cloneDefault(new SizedSet([1])).size).toBe(8);
    expect(cloneDefault(regex).source).toEqual({ own: true });
    expect(Array.from(cloneDefault(bytes))).toEqual([1, 2]);
    expect(new Uint8Array(cloneDefault(buffer))).toHaveLength(4);
  });

  it('clones dates and boxed primitives with shadowed accessors like JSON.stringify', () => {
    expect(cloneDefault(Object.assign(new Date(5), { getTime: 1 }))).toBeInstanceOf(Date);
    cloneDefault(Object.assign(Object(3) as object, { valueOf: 'x' }));
    cloneDefault(Object.assign(Object(3) as object, { valueOf: () => 9 }));
    cloneDefault(Object.assign(Object('s') as object, { toString: () => 'other' }));
    cloneDefault(Object.assign(Object(true) as object, { valueOf: 1 }));
  });

  it('treats proxies and prototype-only imitations of built-ins as ordinary objects', () => {
    const targets: object[] = [
      new Map([['k', 1]]),
      new Set([1]),
      /a/g,
      new ArrayBuffer(2),
      new Uint8Array([1, 2]),
      new Error('boom'),
      Object('str') as object,
      Object(1) as object,
      Object(true) as object,
    ];
    for (const target of targets) {
      cloneDefault(new Proxy(Object.assign(target, { label: 'proxied' }), {}));
      const imitation = Object.create(Object.getPrototypeOf(target) as object) as object;
      Object.defineProperty(imitation, 'label', { value: { nested: 1 }, enumerable: true });
      // String/Error/typed array imitations are serialized from own properties as well.
      cloneDefault(imitation);
    }
    // Native JSON.stringify throws for this one; the manifest must still be produced.
    const fakeDate = Object.create(Date.prototype) as Date;
    expect(fieldDefault(cloneToolDefinition(makeDefinition(fakeDate)))).toEqual({});
  });
});

describe('schema cloner: isolation of content JSON does not serialize', () => {
  it('never shares functions held by Map/Set entries', () => {
    const fn = Object.assign(() => 'x', { meta: { hits: 0 } });
    const map = new Map<unknown, unknown>([
      ['fn', fn],
      [fn, 'by-fn'],
      ['nested', { fn, list: [fn] }],
      ['kept', 1],
    ]);

    const clonedMap = cloneDefault(map);
    const clonedSet = cloneDefault(new Set<unknown>([fn, 'kept']));

    expect([...clonedMap.keys()]).toEqual(['nested', 'kept']);
    expect(clonedMap.get('nested')).toEqual({ list: [null] });
    expect([...clonedSet]).toEqual(['kept']);
    expect(map.size).toBe(4);
  });

  it('deep-clones an object-valued RegExp lastIndex and drops a function-valued one', () => {
    const lastIndex = { nested: { at: 1 } };
    const regex = /a/g;
    (regex as { lastIndex: unknown }).lastIndex = lastIndex;
    const def = makeDefinition(regex);

    const first = fieldDefault(cloneToolDefinition(def)) as { lastIndex: typeof lastIndex };
    expect(first.lastIndex).toEqual({ nested: { at: 1 } });
    first.lastIndex.nested.at = 99;
    const second = fieldDefault(cloneToolDefinition(def)) as { lastIndex: typeof lastIndex };
    expect(second.lastIndex.nested.at).toBe(1);
    expect(lastIndex.nested.at).toBe(1);

    (regex as { lastIndex: unknown }).lastIndex = () => 1;
    expect(cloneDefault(regex).lastIndex).toBe(0);
    regex.lastIndex = 3;
    expect(cloneDefault(regex).lastIndex).toBe(3);
  });

  it('handles densely shared or cyclic Map/Set entries without exponential work', () => {
    let node: Map<string, unknown> = new Map();
    for (let i = 0; i < 60; i++) {
      node = new Map<string, unknown>([
        ['l', node],
        ['r', node],
      ]);
    }
    const cloned = cloneDefault(node);
    expect(cloned.get('l')).toBe(cloned.get('r'));

    const cyclic = new Map<string, unknown>();
    cyclic.set('self', cyclic);
    const clonedCyclic = cloneDefault(cyclic);
    expect(clonedCyclic).not.toBe(cyclic);
    expect(clonedCyclic.get('self')).toBe(clonedCyclic);
  });
});

describe('schema cloner: toJSON(key) for repeated references', () => {
  class Holder {
    a: unknown;
    b: unknown;
    constructor(shared: unknown) {
      this.a = shared;
      this.b = shared;
    }
  }

  it('evaluates toJSON(key) per occurrence when one key returns the object itself', () => {
    const shared = {
      label: 'raw',
      toJSON(key: string): unknown {
        return key === 'a' ? this : { label: key };
      },
    };
    expect(cloneDefault(new Holder(shared))).toEqual({ a: { label: 'raw' }, b: { label: 'b' } });

    const list = Object.assign([1], {
      toJSON(this: unknown, key: string): unknown {
        return key === 'a' ? this : [key];
      },
    });
    expect(cloneDefault(new Holder(list))).toEqual({ a: [1], b: ['b'] });
  });

  it('does not reuse a clone when toJSON(key) returns one mutated scratch object', () => {
    const scratch = { inner: { key: '' } };
    const shared = {
      toJSON(key: string): unknown {
        scratch.inner.key = key;
        return scratch;
      },
    };
    expect(cloneDefault(new Holder(shared))).toEqual({
      a: { inner: { key: 'a' } },
      b: { inner: { key: 'b' } },
    });
  });

  it('asks an ancestor again for its own key before treating it as a cycle', () => {
    class Node {
      label = 'node';
      self: unknown = this;
      toJSON(key: string): unknown {
        return key === 'self' ? { ref: this.label } : this;
      }
    }
    expect(cloneDefault(new Node())).toEqual({ label: 'node', self: { ref: 'node' } });
  });

  it('clones a fully connected cyclic graph without exponential work', () => {
    class GraphNode {
      links: GraphNode[] = [];
      toJSON(): unknown {
        return this;
      }
    }
    const nodes = Array.from({ length: 40 }, () => new GraphNode());
    for (const node of nodes) node.links = nodes;
    const cloned = fieldDefault(cloneToolDefinition(makeDefinition(nodes[0]))) as GraphNode;
    expect(cloned.links).toHaveLength(40);
    expect(cloned.links[0]).toBe(cloned);
  });
});

describe('schema cloner: Error fallback', () => {
  it('keeps name, message and stack non-enumerable when structuredClone rejects the cause', () => {
    const error = new TypeError('boom', { cause: () => 'not cloneable' });
    expect(() => structuredClone(error)).toThrow();

    const cloned = cloneDefault(error);
    expect(JSON.stringify(cloned)).toBe('{}');
    expect(cloned).toBeInstanceOf(Error);
    expect(cloned.message).toBe('boom');
    expect(cloned.name).toBe('TypeError');
    expect(cloned.stack).toBe(error.stack);
    expect(cloned.cause).toBeUndefined();
    for (const key of ['name', 'message', 'stack']) {
      expect(Object.getOwnPropertyDescriptor(cloned, key)?.enumerable).toBe(false);
    }
  });

  it('keeps an own enumerable name and never shares object-valued fields', () => {
    const named = Object.assign(new Error('boom', { cause: () => 1 }), { name: 'Custom' });
    expect(JSON.stringify(cloneDefault(named))).toBe('{"name":"Custom"}');

    const stack = { frames: [1] };
    const odd = new Error('boom', { cause: () => 1 });
    Object.defineProperty(odd, 'stack', { value: stack, enumerable: false });
    expect(cloneDefault(odd).stack).not.toBe(stack);
  });

  it('survives throwing getters in hidden Map/Set entries and Error fallback fields', () => {
    const throwingEntry = {
      get secret(): string {
        throw new Error('entry getter boom');
      },
    };
    const mapWithThrowing = new Map<unknown, unknown>([
      ['bad', throwingEntry],
      ['ok', 1],
    ]);
    const setWithThrowing = new Set<unknown>([throwingEntry, 'ok']);
    expect(cloneDefault(mapWithThrowing).get('ok')).toBe(1);
    expect(cloneDefault(setWithThrowing).has('ok')).toBe(true);

    const hostileError = new Error('initial', { cause: () => 1 });
    Object.defineProperty(hostileError, 'message', {
      get() {
        throw new Error('message getter boom');
      },
      configurable: true,
    });
    expect(cloneDefault(hostileError)).toBeInstanceOf(Error);
  });
});

describe('schema cloner: Round 6 isolation, cycles, toJSON nesting, and built-in overrides', () => {
  it('never invokes an overridden typed-array constructor and isolates Float16Array', () => {
    const f16Ctor = (
      globalThis as {
        Float16Array?: new (values: number[]) => ArrayBufferView & { [i: number]: number };
      }
    ).Float16Array;
    if (f16Ctor) {
      const view = new f16Ctor([1, 2]);
      Object.defineProperty(view, 'constructor', {
        value: function Hijacked() {
          return view;
        },
      });
      const def = makeDefinition(view);
      const first = fieldDefault(cloneToolDefinition(def)) as ArrayBufferView & {
        [i: number]: number;
      };
      expect(first).not.toBe(view);
      first[0] = 9;
      expect(view[0]).toBe(1);
      const second = fieldDefault(cloneToolDefinition(def)) as ArrayBufferView & {
        [i: number]: number;
      };
      expect(second[0]).toBe(1);
    }

    const u8 = new Uint8Array([3, 4]);
    Object.defineProperty(u8, 'constructor', {
      value: function Hijacked() {
        return u8;
      },
    });
    const clonedU8 = cloneDefault(u8);
    expect(clonedU8).not.toBe(u8);
    clonedU8[0] = 77;
    expect(u8[0]).toBe(3);
  });

  it('clones cyclic plain objects and shared toJSON DAGs inside Map/Set in linear time', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.l = cyclic;
    cyclic.r = cyclic;
    const clonedCyclic = fieldDefault(cloneToolDefinition(makeDefinition(cyclic))) as Record<
      string,
      unknown
    >;
    expect(clonedCyclic).not.toBe(cyclic);
    expect(clonedCyclic.l).toBe(clonedCyclic);
    expect(clonedCyclic.r).toBe(clonedCyclic);

    const nodes: Record<string, unknown>[] = Array.from({ length: 30 }, () => ({}));
    for (const node of nodes) node.links = nodes;
    const clonedGraph = fieldDefault(cloneToolDefinition(makeDefinition(nodes[0]))) as {
      links: unknown[];
    };
    expect(clonedGraph.links).toHaveLength(30);
    expect(clonedGraph.links[0]).toBe(clonedGraph);

    let toJsonCalls = 0;
    let leaf: unknown = {
      toJSON() {
        toJsonCalls += 1;
        return { leaf: true };
      },
    };
    for (let i = 0; i < 20; i++) {
      const child = leaf;
      leaf = {
        toJSON() {
          toJsonCalls += 1;
          return { l: child, r: child };
        },
      };
    }
    const set = new Set<unknown>([leaf]);
    cloneDefault(set);
    expect(toJsonCalls).toBeLessThanOrEqual(25);
  });

  it('preserves key-aware nested toJSON(key) and deep (>16 level) toJSON trees', () => {
    const selfWrapping = {
      secret: 1,
      toJSON(key: string): unknown {
        return key === 'inner' ? 'inner' : { inner: this };
      },
    };
    expect(cloneDefault(selfWrapping)).toEqual({ inner: 'inner' });

    let deep: unknown = {
      secret: 'raw',
      v: 'leaf',
      toJSON() {
        return { v: 'leaf' };
      },
    };
    for (let i = 0; i < 25; i++) {
      const next = deep;
      deep = {
        secret: `raw-${i}`,
        next,
        toJSON() {
          return { next };
        },
      };
    }
    const clonedDeep = cloneDefault(deep);
    expect(JSON.stringify(clonedDeep)).not.toContain('secret');
  });

  it('honors overridden Date.toISOString/valueOf and intrinsic RegExp flags', () => {
    class DateOnly extends Date {
      override toISOString(): string {
        return '1970-01-01';
      }
    }
    expect(cloneDefault(new DateOnly(5))).toBe('1970-01-01');

    const dateWithValueOf = new Date(5);
    dateWithValueOf.valueOf = () => Number.NaN;
    expect(cloneDefault(dateWithValueOf)).toBeNull();

    const re = /hi/gi;
    Object.defineProperty(re, 'global', { value: false, enumerable: true, configurable: true });
    const clonedRe = cloneDefault(re);
    expect(clonedRe).toBeInstanceOf(RegExp);
    expect(RegExp.prototype.flags).toBeDefined();
    const intrinsicGlobal = Object.getOwnPropertyDescriptor(RegExp.prototype, 'global')?.get;
    expect(intrinsicGlobal?.call(clonedRe)).toBe(true);
    expect((clonedRe as unknown as { global: boolean }).global).toBe(false);
  });

  it('does not invoke earlier toJSON() hooks twice when a later sibling triggers depth-32 restart', () => {
    let calls = 0;
    const once = {
      secret: 'should-not-leak',
      toJSON() {
        calls += 1;
        if (calls > 1) throw new Error('second invocation');
        return 'ok';
      },
    };
    let deep: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 40; i++) {
      deep = { next: deep };
    }
    const cloned = fieldDefault(
      cloneToolDefinition(makeDefinition({ first: once, second: deep })),
    ) as { first: unknown; second: unknown };
    expect(calls).toBe(1);
    expect(cloned.first).toBe('ok');
  });

  it('invokes stateful sibling toJSON() calls independently when no restart occurs', () => {
    let count = 0;
    const stateful = {
      toJSON() {
        count += 1;
        return count;
      },
    };
    const cloned = fieldDefault(
      cloneToolDefinition(makeDefinition([{ k: stateful }, { k: stateful }])),
    );
    expect(cloned).toEqual([{ k: 1 }, { k: 2 }]);
    expect(count).toBe(2);
  });

  it('handles >16 distinct keys on the same toJSON object without cutting off early', () => {
    let depth = 0;
    const chain = {
      secret: 'raw',
      toJSON(_key: string): unknown {
        depth += 1;
        if (depth <= 25) {
          return { [`k${depth}`]: this };
        }
        return 'done';
      },
    };
    const cloned = fieldDefault(cloneToolDefinition(makeDefinition(chain)));
    expect(JSON.stringify(cloned)).toContain('"k25":"done"');
    expect(JSON.stringify(cloned)).not.toContain('secret');
  });

  it('terminates quickly on branching self-referential and fresh-instance toJSON explosions', () => {
    const selfFan = {
      secret: 'raw-fan',
      toJSON() {
        return Array(10).fill(this);
      },
    };
    const t0 = performance.now();
    expect(() => cloneToolDefinition(makeDefinition(selfFan))).toThrow(RangeError);
    expect(performance.now() - t0).toBeLessThan(1000);

    class Branching {
      secret = 'raw-branch';
      toJSON() {
        return { l: new Branching(), r: new Branching() };
      }
    }
    const t1 = performance.now();
    expect(() => cloneToolDefinition(makeDefinition(new Branching()))).toThrow(RangeError);
    expect(performance.now() - t1).toBeLessThan(1000);
  });

  it('handles >4096 flat toJSON objects without leaking raw fields (with or without depth-32 restart)', () => {
    const makeMoney = (id: number) => ({
      secret: `raw-${id}`,
      toJSON() {
        return 'm';
      },
    });
    const wide = Array.from({ length: 4097 }, (_, i) => makeMoney(i));
    const clonedWide = fieldDefault(cloneToolDefinition(makeDefinition(wide))) as unknown[];
    expect(clonedWide).toHaveLength(4097);
    expect(clonedWide.every((v) => v === 'm')).toBe(true);

    // 4096 flat hooks followed by a deep-40 sibling triggering restart
    let calls = 0;
    const tracked = Array.from({ length: 4096 }, (_, i) => ({
      secret: `leak-${i}`,
      toJSON() {
        calls += 1;
        return `m-${i}`;
      },
    }));
    let deep: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 40; i++) deep = { next: deep };
    const clonedRestart = fieldDefault(
      cloneToolDefinition(makeDefinition({ items: tracked, deep })),
    ) as { items: string[] };
    expect(calls).toBe(4096);
    expect(clonedRestart.items[0]).toBe('m-0');
    expect(clonedRestart.items[4095]).toBe('m-4095');
  });

  it('preserves independent materialized results across depth-32 restart when hooks reuse one scratch object', () => {
    const scratch = { n: 0 };
    const makeHook = (val: number) => ({
      toJSON() {
        scratch.n = val;
        return scratch;
      },
    });
    let deep: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 40; i++) deep = { next: deep };
    const cloned = fieldDefault(
      cloneToolDefinition(makeDefinition({ a: makeHook(1), b: makeHook(2), deep })),
    ) as { a: { n: number }; b: { n: number } };
    expect(cloned.a).toEqual({ n: 1 });
    expect(cloned.b).toEqual({ n: 2 });
  });

  it('omits Map entries throwing user RangeError without aborting cloning', () => {
    const bad = {
      get boom() {
        return new Date(Number.NaN).toISOString();
      },
    };
    const m = new Map<unknown, unknown>([['k', bad]]);
    expect(() => cloneDefault(m)).not.toThrow();
  });

  it('detects DataView via intrinsic brands without invoking user-controlled Symbol.toStringTag', () => {
    const spoofed = new Float64Array([1.5, 2.5]);
    Object.defineProperty(spoofed, Symbol.toStringTag, {
      value: 'DataView',
      configurable: true,
    });
    const clonedSpoofed = cloneDefault(spoofed) as Float64Array;
    expect(clonedSpoofed).toBeInstanceOf(Float64Array);
    expect(Array.from(clonedSpoofed)).toEqual([1.5, 2.5]);

    const throwingTag = new Uint8Array([1, 2]);
    Object.defineProperty(throwingTag, Symbol.toStringTag, {
      get() {
        throw new Error('must not read user Symbol.toStringTag');
      },
      configurable: true,
    });
    const clonedThrowing = cloneDefault(throwingTag) as Uint8Array;
    expect(clonedThrowing).toBeInstanceOf(Uint8Array);
    expect(Array.from(clonedThrowing)).toEqual([1, 2]);
  });

  it('preserves cross-realm TypedArray types and values without calling value.constructor', async () => {
    const vm = await import('node:vm');
    const foreign = vm.runInNewContext('new Float64Array([1.5, 2.5])') as Float64Array;
    const cloned = cloneDefault(foreign) as Float64Array;
    expect(cloned).toBeInstanceOf(Float64Array);
    expect(Array.from(cloned)).toEqual([1.5, 2.5]);
    cloned[0] = 99;
    expect(foreign[0]).toBe(1.5);
  });

  it('honors Date Symbol.toPrimitive overrides and invalid Dates with throwing toISOString getters', () => {
    const d1 = new Date(5);
    Object.defineProperty(d1, Symbol.toPrimitive, {
      value: () => Number.NaN,
      configurable: true,
    });
    expect(cloneDefault(d1)).toBeNull();

    const invalidDate = new Date(Number.NaN);
    Object.defineProperty(invalidDate, 'toISOString', {
      get() {
        throw new Error('must not read toISOString on invalid Date');
      },
    });
    expect(cloneDefault(invalidDate)).toBeNull();
  });

  it('clones detached DataView into an empty DataView without throwing TypeError', () => {
    const ab = new ArrayBuffer(8);
    const dv = new DataView(ab);
    structuredClone(ab, { transfer: [ab] });
    const clonedDetached = fieldDefault(cloneToolDefinition(makeDefinition(dv)));
    expect(clonedDetached).toBeInstanceOf(DataView);
    expect((clonedDetached as DataView).byteLength).toBe(0);
  });

  it('prevents stale nested replay, double-invocation in Map/throwing-result hooks, and stack-overflow raw leaks', () => {
    let deep40: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 40; i++) deep40 = { next: deep40 };

    // 1. Materialized outer hook discards nested outcomes so later siblings evaluate fresh
    let sharedCounter = 0;
    const shared = {
      toJSON() {
        sharedCounter += 1;
        return { n: sharedCounter };
      },
    };
    const outerWithShared = {
      toJSON() {
        return { x: shared };
      },
    };
    const clonedNested = fieldDefault(
      cloneToolDefinition(makeDefinition({ a: outerWithShared, b: { x: shared }, deep40 })),
    ) as { a: { x: { n: number } }; b: { x: { n: number } } };
    expect(clonedNested.a.x).toEqual({ n: 1 });
    expect(clonedNested.b.x).toEqual({ n: 2 });
    expect(clonedNested.a.x).not.toBe(clonedNested.b.x);

    // 2. Reused content in Map replays from state.clones without invoking toJSON twice
    let mapCalls = 0;
    const mapHook = {
      toJSON() {
        mapCalls += 1;
        return { n: mapCalls };
      },
    };
    const m = new Map<unknown, unknown>([
      ['a', mapHook],
      ['b', mapHook],
    ]);
    const clonedMap = fieldDefault(cloneToolDefinition(makeDefinition({ m, deep40 }))) as {
      m: Map<unknown, unknown>;
    };
    expect(mapCalls).toBe(1);
    expect(clonedMap.m.get('a')).toEqual({ n: 1 });
    expect(clonedMap.m.get('b')).toEqual({ n: 1 });

    // 3. Hook whose result fails to clone records `{ kind: 'none' }` and is not called again on restart
    let badThenGoodCalls = 0;
    const badThenGood = {
      toJSON() {
        badThenGoodCalls += 1;
        if (badThenGoodCalls === 1) {
          return {
            get boom() {
              throw new Error('result getter failed');
            },
          };
        }
        return { ok: badThenGoodCalls };
      },
    };
    const clonedBadGood = fieldDefault(
      cloneToolDefinition(makeDefinition({ p: { k: badThenGood }, q: { k: badThenGood }, deep40 })),
    ) as { q: { k: { ok: number } } };
    expect(badThenGoodCalls).toBe(2);
    expect(clonedBadGood.q.k).toEqual({ ok: 2 });

    // 4. Deep object or linear fresh-instance toJSON chain fails with RangeError (never leaks raw fields)
    let deep3000: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 3000; i++) deep3000 = { next: deep3000 };
    const deepHook = {
      secret: 'raw-must-not-leak',
      toJSON() {
        return deep3000;
      },
    };
    expect(() => cloneToolDefinition(makeDefinition(deepHook))).toThrow(RangeError);

    class LinearChain {
      secret = 'raw-linear';
      toJSON() {
        return { next: new LinearChain() };
      }
    }
    expect(() => cloneToolDefinition(makeDefinition(new LinearChain()))).toThrow(RangeError);

    // 5. Shared hiddenClones across Map/Set entries and depth-32 restart (no double calls, no stale visible replay)
    let mapSharedCalls = 0;
    const mapShared = {
      secret: 'must-not-expose',
      toJSON() {
        mapSharedCalls += 1;
        if (mapSharedCalls > 1) throw new Error('second call in Map');
        return { n: mapSharedCalls };
      },
    };
    const outerMapHook = {
      toJSON() {
        return { x: mapShared };
      },
    };
    const sharedMap = new Map<unknown, unknown>([
      ['first', outerMapHook],
      ['second', { x: mapShared }],
    ]);
    const clonedSharedMap = fieldDefault(
      cloneToolDefinition(makeDefinition({ sharedMap, deep40 })),
    ) as { sharedMap: Map<string, { x: { n: number } }> };
    expect(mapSharedCalls).toBe(1);
    expect(clonedSharedMap.sharedMap.get('first')?.x).toEqual({ n: 1 });
    expect(clonedSharedMap.sharedMap.get('second')?.x).toEqual({ n: 1 });

    let msCounter = 0;
    const msShared = {
      toJSON() {
        msCounter += 1;
        return { n: msCounter };
      },
    };
    const msMap = new Map<unknown, unknown>([['a', { x: msShared }]]);
    const msSet = new Set<unknown>([{ x: msShared }]);
    const clonedMs = fieldDefault(
      cloneToolDefinition(makeDefinition({ msMap, msSet, visible: { x: msShared }, deep40 })),
    ) as { visible: { x: { n: number } } };
    expect(msCounter).toBe(3);
    expect(clonedMs.visible.x).toEqual({ n: 3 });

    // 6. Wide array of 4,097 siblings each with a nested toJSON hook succeeds, while a single
    //    hook exceeding the budget across a depth-32 restart throws RangeError.
    const wideNested = Array.from({ length: 4097 }, (_, i) => ({
      toJSON() {
        return { inner: { toJSON: () => i } };
      },
    }));
    const clonedWideNested = fieldDefault(
      cloneToolDefinition(makeDefinition(wideNested)),
    ) as Array<{ inner: number }>;
    expect(clonedWideNested).toHaveLength(4097);
    expect(clonedWideNested[4096]).toEqual({ inner: 4096 });

    const makeSmallHooks = (n: number) => Array.from({ length: n }, () => ({ toJSON: () => 'v' }));
    const overBudgetRestart = {
      toJSON() {
        return { a: makeSmallHooks(3000), d: deep40, b: makeSmallHooks(3000) };
      },
    };
    expect(() => cloneToolDefinition(makeDefinition(overBudgetRestart))).toThrow(
      /Maximum schema clone depth or nested toJSON expansion exceeded/,
    );

    // 7. R11 regressions:
    // (a) Hidden hook returning undefined on first call is memoized across restart (not called twice)
    let undefHookCalls = 0;
    const undefHook = {
      toJSON() {
        undefHookCalls += 1;
        return undefHookCalls === 1 ? undefined : undefHookCalls;
      },
    };
    const clonedUndef = fieldDefault(
      cloneToolDefinition(
        makeDefinition({
          m: new Map<unknown, unknown>([['k', undefHook]]),
          deep40,
          visible: undefHook,
        }),
      ),
    ) as { m: Map<string, unknown>; visible: number };
    expect(undefHookCalls).toBe(2);
    expect(clonedUndef.m.get('k')).toBeUndefined();
    expect(clonedUndef.visible).toBe(2);

    // (b) Indirect Map/Set cycle preserved across depth-32 restart and repeated visible references
    const indirectMap = new Map<unknown, unknown>();
    indirectMap.set('back', new Set([indirectMap]));
    const clonedIndirect = fieldDefault(
      cloneToolDefinition(makeDefinition({ m: indirectMap, deep40 })),
    ) as { m: Map<string, Set<unknown>> };
    expect(clonedIndirect.m.get('back')?.has(clonedIndirect.m)).toBe(true);

    const repeatedMap = new Map<unknown, unknown>();
    repeatedMap.set('back', new Set([repeatedMap]));
    const clonedRepeated = fieldDefault(
      cloneToolDefinition(makeDefinition({ first: repeatedMap, second: repeatedMap })),
    ) as { first: Map<string, Set<unknown>>; second: Map<string, Set<unknown>> };
    expect(clonedRepeated.first.get('back')?.has(clonedRepeated.first)).toBe(true);
    expect(clonedRepeated.second.get('back')?.has(clonedRepeated.second)).toBe(true);

    // Repeated indirect Map cycle across restart AND hidden hook returning `{ self: m }` across restart
    const clonedRepeatedRestart = fieldDefault(
      cloneToolDefinition(makeDefinition({ first: repeatedMap, second: repeatedMap, z: deep40 })),
    ) as { first: Map<string, Set<unknown>>; second: Map<string, Set<unknown>> };
    expect(clonedRepeatedRestart.first.get('back')?.has(clonedRepeatedRestart.first)).toBe(true);
    expect(clonedRepeatedRestart.second.get('back')?.has(clonedRepeatedRestart.second)).toBe(true);

    let selfHookCalls = 0;
    const mapWithSelfHook = new Map<unknown, unknown>();
    mapWithSelfHook.set('h', {
      toJSON() {
        selfHookCalls += 1;
        return { self: mapWithSelfHook };
      },
    });
    const clonedSelfHook = fieldDefault(
      cloneToolDefinition(makeDefinition({ m: mapWithSelfHook, z: deep40 })),
    ) as { m: Map<string, { self: unknown }> };
    expect(selfHookCalls).toBe(1);
    expect(clonedSelfHook.m.get('h')?.self).toBe(clonedSelfHook.m);

    // (c) Hidden references to visible ancestors preserved (Map, Set, Error.cause, RegExp.lastIndex)
    class Box {
      m: Map<string, unknown>;
      s: Set<unknown>;
      constructor() {
        this.m = new Map([['parent', this]]);
        this.s = new Set([this]);
      }
    }
    const box = new Box();
    const clonedBox = fieldDefault(cloneToolDefinition(makeDefinition({ box }))) as {
      box: { m: Map<string, unknown>; s: Set<unknown> };
    };
    expect(clonedBox.box.m.get('parent')).toBe(clonedBox.box);
    expect(clonedBox.box.s.has(clonedBox.box)).toBe(true);

    const selfErr = new Error('loop');
    Object.defineProperty(selfErr, 'cause', {
      value: selfErr,
      enumerable: false,
      configurable: true,
    });
    const clonedErr = fieldDefault(cloneToolDefinition(makeDefinition({ err: selfErr }))) as {
      err: Error & { cause?: unknown };
    };
    expect(clonedErr.err.cause).toBe(clonedErr.err);

    const selfRe = /abc/g;
    (selfRe as unknown as { lastIndex: unknown }).lastIndex = selfRe;
    const clonedRe = fieldDefault(cloneToolDefinition(makeDefinition({ re: selfRe }))) as {
      re: RegExp & { lastIndex: unknown };
    };
    expect(clonedRe.re.lastIndex).toBe(clonedRe.re);

    // (d) Failed hidden object entry is omitted even when referenced twice in the same Map (with or without restart)
    const failingHidden = {
      a: 1,
      get fail() {
        throw new Error('hidden getter boom');
      },
    };
    const clonedFailMapNoRestart = fieldDefault(
      cloneToolDefinition(
        makeDefinition({
          m: new Map<unknown, unknown>([
            ['a', failingHidden],
            ['b', failingHidden],
          ]),
        }),
      ),
    ) as { m: Map<string, unknown> };
    expect(clonedFailMapNoRestart.m.size).toBe(0);
    const clonedFailMap = fieldDefault(
      cloneToolDefinition(
        makeDefinition({
          m: new Map<unknown, unknown>([
            ['a', failingHidden],
            ['b', failingHidden],
          ]),
          deep40,
        }),
      ),
    ) as { m: Map<string, unknown> };
    expect(clonedFailMap.m.size).toBe(0);

    // (e) Visible one-shot toJSON hook (including repeated reference) after key-cycle/object-cycle
    //     replays across restart without leaking raw fields, and hidden clones never bypass visible toJSON
    let cycleCalls = 0;
    let onceCalls = 0;
    const keyAwareShared = {
      secret: 'RAW',
      toJSON(k: string) {
        return k === '' ? this : 'ok';
      },
    };
    class Holder {
      c = {
        toJSON() {
          cycleCalls += 1;
          return cycleCalls === 1 ? { c: this } : 'done';
        },
      };
      m = new Map<unknown, unknown>([['k', keyAwareShared]]);
      visible = keyAwareShared;
      once = {
        secret: 'RAW',
        toJSON() {
          onceCalls += 1;
          if (onceCalls > 1) throw new Error('called twice');
          return 'ok';
        },
      };
      second = this.once;
    }
    const clonedCycleHolder = fieldDefault(
      cloneToolDefinition(makeDefinition({ o: new Holder(), z: deep40 })),
    ) as { o: { once: unknown; second: unknown; visible: unknown } };
    expect(onceCalls).toBe(1);
    expect(clonedCycleHolder.o.once).toBe('ok');
    expect(clonedCycleHolder.o.second).toBe('ok');
    expect(clonedCycleHolder.o.visible).toBe('ok');

    // Without restart: hidden clone of keyAwareShared must not short-circuit visible toJSON
    let cycleCallsNoRestart = 0;
    class HolderNoRestart {
      c = {
        toJSON() {
          cycleCallsNoRestart += 1;
          return cycleCallsNoRestart === 1 ? { c: this } : 'done';
        },
      };
      m = new Map<unknown, unknown>([['k', keyAwareShared]]);
      visible = keyAwareShared;
    }
    const clonedNoRestart = fieldDefault(
      cloneToolDefinition(makeDefinition({ o: new HolderNoRestart() })),
    ) as { o: { visible: unknown } };
    expect(clonedNoRestart.o.visible).toBe('ok');

    // (f) R13 regressions:
    // - Sibling visible properties after a cyclic class instance do NOT inherit `reuse`
    let sibCycleCalls = 0;
    class SibCycleHolder {
      c = {
        toJSON() {
          sibCycleCalls += 1;
          return sibCycleCalls === 1 ? { c: this } : 'done';
        },
      };
    }
    const sibAware = {
      secret: 'RAW',
      toJSON(k: string) {
        return k === 'a' ? this : 'ok';
      },
    };
    const clonedSib = fieldDefault(
      cloneToolDefinition(
        makeDefinition({ o: new SibCycleHolder(), a: sibAware, b: sibAware, deep40 }),
      ),
    ) as { b: unknown };
    expect(clonedSib.b).toBe('ok');

    // - Repeated independent Maps stay distinct after a cyclic Holder
    const clonedDistinctMaps = fieldDefault(
      cloneToolDefinition(
        makeDefinition({
          o: new SibCycleHolder(),
          m1: repeatedMap,
          m2: repeatedMap,
          deep40,
        }),
      ),
    ) as { m1: Map<string, Set<unknown>>; m2: Map<string, Set<unknown>> };
    expect(clonedDistinctMaps.m1).not.toBe(clonedDistinctMaps.m2);
    expect(clonedDistinctMaps.m1.get('back')?.has(clonedDistinctMaps.m1)).toBe(true);
    expect(clonedDistinctMaps.m2.get('back')?.has(clonedDistinctMaps.m2)).toBe(true);

    // - Nested hidden containers preserve inner cycles AND shared hidden DAG stays O(N)
    const innerMap = new Map<unknown, unknown>();
    innerMap.set('back', new Set([innerMap]));
    const outerMap = new Map<unknown, unknown>([['inner', innerMap]]);
    const clonedNestedMap = fieldDefault(
      cloneToolDefinition(makeDefinition({ outer: outerMap, deep40 })),
    ) as { outer: Map<string, Map<string, Set<unknown>>> };
    const clonedInner = clonedNestedMap.outer.get('inner');
    expect(clonedInner?.get('back')?.has(clonedInner)).toBe(true);

    let dagHiddenReads = 0;
    let hiddenDag: unknown = {
      get value() {
        dagHiddenReads += 1;
        return 1;
      },
    };
    for (let i = 0; i < 12; i++) {
      hiddenDag = new Map<unknown, unknown>([
        ['l', new Set([hiddenDag])],
        ['r', new Set([hiddenDag])],
      ]);
    }
    cloneToolDefinition(makeDefinition(hiddenDag));
    expect(dagHiddenReads).toBe(1);

    // - Nested one-shot visible hook inside a cyclic hook runs once and does not leak raw fields
    let nestedOnceCalls = 0;
    const nestedOnce = {
      secret: 'RAW',
      toJSON() {
        nestedOnceCalls += 1;
        if (nestedOnceCalls > 1) throw new Error('twice');
        return 'ok';
      },
    };
    class NestedOnceHolder {
      c = {
        toJSON() {
          return { c: this, once: nestedOnce };
        },
      };
      second = nestedOnce;
    }
    const clonedNestedOnce = fieldDefault(
      cloneToolDefinition(makeDefinition({ o: new NestedOnceHolder(), deep40 })),
    ) as { o: { second: unknown } };
    expect(nestedOnceCalls).toBe(1);
    expect(clonedNestedOnce.o.second).toBe('ok');

    // - Multiple ancestor-referencing hidden hooks ALL rebind to the final Map clone
    const multiHookMap = new Map<unknown, unknown>();
    for (const k of ['a', 'b']) {
      multiHookMap.set(k, {
        toJSON() {
          return { self: multiHookMap };
        },
      });
    }
    const clonedMultiHook = fieldDefault(
      cloneToolDefinition(makeDefinition({ m: multiHookMap, deep40 })),
    ) as { m: Map<string, { self: unknown }> };
    expect(clonedMultiHook.m.get('a')?.self).toBe(clonedMultiHook.m);
    expect(clonedMultiHook.m.get('b')?.self).toBe(clonedMultiHook.m);

    // - Failed hidden object is rolled back even when referenced through a child entry
    const failChild: Record<string, unknown> = {};
    const failParent = {
      a: 1,
      child: failChild,
      get fail() {
        throw new Error('fail');
      },
    };
    failChild.parent = failParent;
    const rollbackMap = new Map<unknown, unknown>([
      ['a', failParent],
      ['b', failParent],
      ['c', failChild],
    ]);
    const clonedRollback = fieldDefault(
      cloneToolDefinition(makeDefinition({ m: rollbackMap, deep40 })),
    ) as { m: Map<string, unknown> };
    expect(clonedRollback.m.size).toBe(0);

    // (g) R14 regressions:
    // - Earlier clones (e.g. on Date extra props or prior sibling) do not bypass visible toJSON(key)
    //   inside a later key-cyclic class instance
    let r14Calls = 0;
    const r14Shared = {
      secret: 'RAW',
      toJSON(k: string) {
        return k === 'a' ? this : 'ok';
      },
    };
    class R14Holder {
      c = {
        toJSON() {
          r14Calls += 1;
          return r14Calls === 1 ? { c: this } : {};
        },
      };
      b = r14Shared;
    }
    const r14Cloned = fieldDefault(
      cloneToolDefinition(
        makeDefinition({
          date: Object.assign(new Date(0), { a: r14Shared }),
          o: new R14Holder(),
        }),
      ),
    ) as { o: { b: unknown } };
    expect(r14Cloned.o.b).toBe('ok');

    // - Layered cyclic class graph stays O(N) (no exponential blowup across nested class frames)
    let layeredReads = 0;
    class Branch {
      l?: Branch;
      r?: Branch;
      back?: Branch;
      constructor(child?: Branch) {
        this.l = child;
        this.r = child;
      }
    }
    const layeredLeaf = new Branch();
    Object.defineProperty(layeredLeaf, 'count', {
      enumerable: true,
      get() {
        layeredReads += 1;
        return layeredReads;
      },
    });
    let layeredRoot = layeredLeaf;
    for (let i = 0; i < 20; i++) {
      layeredRoot = new Branch(layeredRoot);
    }
    layeredLeaf.back = layeredRoot;
    const tLayered = performance.now();
    cloneToolDefinition(makeDefinition(layeredRoot));
    expect(layeredReads).toBe(1);
    expect(performance.now() - tLayered).toBeLessThan(500);

    // - Failed hidden toJSON materialization rolls back partial clones cleanly
    const badChild: Record<string, unknown> = {};
    const badFromHook = {
      child: badChild,
      get boom() {
        throw new Error('bad');
      },
    };
    badChild.parent = badFromHook;
    const badHook = {
      toJSON() {
        return badFromHook;
      },
    };
    const badHookMap = new Map<unknown, unknown>([
      ['first', new Set([badHook])],
      ['second', badChild],
    ]);
    const clonedBadHookMap = fieldDefault(
      cloneToolDefinition(makeDefinition({ m: badHookMap })),
    ) as { m: Map<string, unknown> };
    expect(clonedBadHookMap.m.has('second')).toBe(false);

    // (h) R15 regressions:
    // - Cyclic extra properties on a finite Date / boxed primitive stay in hidden state
    //   and never leak `cyclic` or stale clones into unrelated visible siblings or same-class fields
    const r15Shared = {
      secret: 'RAW',
      toJSON(k: string) {
        return k === 'a' ? this : 'ok';
      },
    };
    const cyclicDate = Object.assign(new Date(0), { a: r15Shared }) as Date & {
      a: unknown;
      self?: unknown;
    };
    cyclicDate.self = cyclicDate;
    const clonedCyclicDate = fieldDefault(
      cloneToolDefinition(makeDefinition({ date: cyclicDate, b: r15Shared })),
    ) as { date: Date & { self?: unknown }; b: unknown };
    expect(clonedCyclicDate.b).toBe('ok');
    expect(clonedCyclicDate.date.self).toBe(clonedCyclicDate.date);

    const ownerRoot: Record<string, unknown> = {};
    ownerRoot.created = Object.assign(new Date(0), { owner: ownerRoot });
    ownerRoot.a = r15Shared;
    ownerRoot.b = r15Shared;
    const clonedOwnerRoot = fieldDefault(cloneToolDefinition(makeDefinition(ownerRoot))) as {
      created: Date & { owner: unknown };
      b: unknown;
    };
    expect(clonedOwnerRoot.b).toBe('ok');
    expect(clonedOwnerRoot.created.owner).toBe(clonedOwnerRoot);

    let r15HolderCalls = 0;
    class R15Holder {
      date = Object.assign(new Date(0), { a: r15Shared });
      c = {
        toJSON() {
          r15HolderCalls += 1;
          return r15HolderCalls === 1 ? { c: this } : {};
        },
      };
      b = r15Shared;
    }
    const clonedR15Holder = fieldDefault(
      cloneToolDefinition(makeDefinition({ o: new R15Holder() })),
    ) as { o: { b: unknown } };
    expect(clonedR15Holder.o.b).toBe('ok');

    // (i) R16 regressions:
    // - Date with disabled `toJSON: null` keeps own properties visible (distinct key-aware toJSON calls)
    const keyEcho = {
      toJSON(k: string) {
        return k;
      },
    };
    const disabledToJsonDate = Object.assign(new Date(0), {
      toJSON: null,
      a: keyEcho,
      b: keyEcho,
    });
    const clonedDisabledDate = fieldDefault(
      cloneToolDefinition(makeDefinition(disabledToJsonDate)),
    ) as { toJSON: null; a: string; b: string };
    expect(JSON.stringify(clonedDisabledDate)).toBe('{"toJSON":null,"a":"a","b":"b"}');

    // - Boxed Number with one-shot throwing `toJSON` getter is only read once, and boxed Number
    //   returned from another `toJSON` with throwing `toJSON` getter is never inspected
    let boxedGetterReads = 0;
    const oneShotBoxed = new Number(7);
    Object.defineProperty(oneShotBoxed, 'toJSON', {
      configurable: true,
      enumerable: false,
      get() {
        boxedGetterReads += 1;
        if (boxedGetterReads > 1) throw new Error('read twice');
        return undefined;
      },
    });
    const clonedOneShotBoxed = fieldDefault(
      cloneToolDefinition(makeDefinition({ n: oneShotBoxed })),
    ) as { n: number };
    expect(boxedGetterReads).toBe(1);
    expect(JSON.stringify(clonedOneShotBoxed)).toBe('{"n":7}');

    const throwingBoxed = new Number(3);
    Object.defineProperty(throwingBoxed, 'toJSON', {
      configurable: true,
      enumerable: false,
      get() {
        throw new Error('should not inspect');
      },
    });
    const wrappedThrowingBoxed = {
      toJSON() {
        return throwingBoxed;
      },
    };
    const clonedWrappedBoxed = fieldDefault(
      cloneToolDefinition(makeDefinition({ n: wrappedThrowingBoxed })),
    ) as { n: number };
    expect(JSON.stringify(clonedWrappedBoxed)).toBe('{"n":3}');

    // - Boxed primitive with self-returning toJSON and cyclic extras never pollutes visible siblings
    const selfBoxed = Object.assign(new Number(1), {
      a: r15Shared,
      toJSON() {
        return this;
      },
    }) as number & { a: unknown; self?: unknown };
    selfBoxed.self = selfBoxed;
    const clonedSelfBoxed = fieldDefault(
      cloneToolDefinition(makeDefinition({ d: selfBoxed, b: r15Shared })),
    ) as { b: unknown };
    expect(clonedSelfBoxed.b).toBe('ok');

    // (j) R17 regressions:
    // - `toJSON` functions with shadowed `.call` or null prototype still invoke via Reflect.apply
    const shadowedCallFn = Object.assign(
      function (this: { v: string }, k: string) {
        return `${this.v}:${k}`;
      },
      { call: () => 'BAD' },
    );
    const nullCallFn = Object.assign(
      function (this: { v: string }, k: string) {
        return `${this.v}:${k}`;
      },
      { call: null },
    );
    const nullProtoFn = Object.setPrototypeOf(function (this: { v: string }, k: string) {
      return `${this.v}:${k}`;
    }, null);
    const clonedFnCases = fieldDefault(
      cloneToolDefinition(
        makeDefinition({
          a: { v: 'ok', toJSON: shadowedCallFn },
          b: { v: 'ok', toJSON: nullCallFn },
          c: { v: 'ok', toJSON: nullProtoFn },
        }),
      ),
    );
    expect(JSON.stringify(clonedFnCases)).toBe('{"a":"ok:a","b":"ok:b","c":"ok:c"}');

    // - Enumerable `toJSON` getters on boxed Number are read at most once (and never when skipToJson)
    let enumBoxedReads = 0;
    const enumOneShotBoxed = new Number(9);
    Object.defineProperty(enumOneShotBoxed, 'toJSON', {
      configurable: true,
      enumerable: true,
      get() {
        enumBoxedReads += 1;
        if (enumBoxedReads > 1) throw new Error('enumerable read twice');
        return undefined;
      },
    });
    expect(
      JSON.stringify(fieldDefault(cloneToolDefinition(makeDefinition({ n: enumOneShotBoxed })))),
    ).toBe('{"n":9}');
    expect(enumBoxedReads).toBe(1);

    const enumThrowingBoxed = new Number(3);
    Object.defineProperty(enumThrowingBoxed, 'toJSON', {
      configurable: true,
      enumerable: true,
      get() {
        throw new Error('enumerable throwing getter');
      },
    });
    expect(
      JSON.stringify(
        fieldDefault(
          cloneToolDefinition(makeDefinition({ n: { toJSON: () => enumThrowingBoxed } })),
        ),
      ),
    ).toBe('{"n":3}');

    // - Bypassed Date returned from `toJSON` serializes its own properties like native JSON.stringify,
    //   and a self-referential `d.self = d` before `d.a` never corrupts visible sibling `b`
    const keyFmt = {
      toJSON(k: string) {
        return k === 'b' ? 'ok' : `key:${k}`;
      },
    };
    const wrappedSelfDate = new Date(0) as Date & { self?: unknown; a?: unknown };
    wrappedSelfDate.self = wrappedSelfDate;
    wrappedSelfDate.a = keyFmt;
    const wrappedDateRes = fieldDefault(
      cloneToolDefinition(makeDefinition({ d: { toJSON: () => wrappedSelfDate }, b: keyFmt })),
    );
    expect(JSON.stringify(wrappedDateRes)).toBe(
      JSON.stringify({ d: { toJSON: () => wrappedSelfDate }, b: keyFmt }),
    );

    const nonEnumDisabledDate = Object.assign(new Date(0), { a: 1 });
    Object.defineProperty(nonEnumDisabledDate, 'toJSON', { value: null, enumerable: false });
    expect(
      JSON.stringify(fieldDefault(cloneToolDefinition(makeDefinition(nonEnumDisabledDate)))),
    ).toBe('{"a":1}');

    // (k) R18 regression: cyclic extra property (`n.self = n`) on a boxed primitive
    //     with an enumerable one-shot `toJSON` getter must resolve the hidden ancestor
    //     BEFORE inspecting `toJSON`, both directly and when returned from a parent `toJSON`
    let cyclicBoxedReads = 0;
    const cyclicBoxed = new Number(9) as number & { self?: unknown };
    cyclicBoxed.self = cyclicBoxed;
    Object.defineProperty(cyclicBoxed, 'toJSON', {
      configurable: true,
      enumerable: true,
      get() {
        cyclicBoxedReads += 1;
        if (cyclicBoxedReads > 1) throw new Error('cyclic boxed read twice');
        return undefined;
      },
    });
    const clonedCyclicBoxed = fieldDefault(
      cloneToolDefinition(makeDefinition({ n: cyclicBoxed })),
    ) as { n: number & { self?: unknown } };
    expect(cyclicBoxedReads).toBe(1);
    expect(JSON.stringify(clonedCyclicBoxed)).toBe('{"n":9}');
    expect(clonedCyclicBoxed.n.self).toBe(clonedCyclicBoxed.n);

    const cyclicWrappedBoxed = new Number(9) as number & { self?: unknown };
    cyclicWrappedBoxed.self = cyclicWrappedBoxed;
    Object.defineProperty(cyclicWrappedBoxed, 'toJSON', {
      configurable: true,
      enumerable: true,
      get() {
        throw new Error('should not read toJSON on returned cyclic boxed primitive');
      },
    });
    const clonedCyclicWrapped = fieldDefault(
      cloneToolDefinition(
        makeDefinition({ n: { raw: 'fallback', toJSON: () => cyclicWrappedBoxed } }),
      ),
    ) as { n: number & { self?: unknown } };
    expect(JSON.stringify(clonedCyclicWrapped)).toBe('{"n":9}');
    expect(clonedCyclicWrapped.n.self).toBe(clonedCyclicWrapped.n);
  });
});
