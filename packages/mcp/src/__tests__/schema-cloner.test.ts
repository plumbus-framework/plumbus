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
});
