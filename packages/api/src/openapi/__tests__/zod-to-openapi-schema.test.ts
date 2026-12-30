import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { buildRequestBodySchema } from '../schema-params.js';
import {
  cloneJsonSchema,
  getCachedOpenApiEntry,
  zodToOpenApiSchema,
} from '../zod-to-openapi-schema.js';

describe('zodToOpenApiSchema', () => {
  it('handles many optional fields without Anthropic limits', () => {
    const fields: Record<string, z.ZodOptional<z.ZodString>> = {};
    for (let i = 0; i < 30; i++) {
      fields[`field${i}`] = z.string().optional();
    }
    const schema = z.object(fields);
    expect(() => zodToOpenApiSchema(schema)).not.toThrow();
    const json = zodToOpenApiSchema(schema);
    expect(json.type).toBe('object');
    expect(Object.keys((json.properties ?? {}) as object).length).toBe(30);
  });

  it('preserves string constraints', () => {
    const schema = z.object({
      code: z
        .string()
        .min(3)
        .max(10)
        .regex(/^[a-z]+$/),
      email: z.string().email(),
    });
    const json = zodToOpenApiSchema(schema);
    const props = json.properties as Record<string, Record<string, unknown>>;
    expect(props.code.minLength).toBe(3);
    expect(props.code.maxLength).toBe(10);
    expect(props.code.pattern).toBe('^[a-z]+$');
    expect(props.email.format).toBe('email');
  });

  it('preserves numeric constraints', () => {
    const schema = z.object({ limit: z.number().int().min(1).max(100) });
    const json = zodToOpenApiSchema(schema);
    const limit = (json.properties as Record<string, Record<string, unknown>>).limit;
    expect(limit.type).toBe('integer');
    expect(limit.minimum).toBe(1);
    expect(limit.maximum).toBe(100);
  });

  it('returns fresh clones so mutating a returned schema cannot poison the cache', () => {
    const schema = z.object({
      id: z.string().uuid(),
      nested: z.object({ tag: z.string() }),
    });
    const first = zodToOpenApiSchema(schema);
    first.type = 'MUTATED';
    (
      (first.properties as Record<string, Record<string, unknown>>).nested.properties as Record<
        string,
        Record<string, unknown>
      >
    ).tag.type = 'MUTATED';

    const second = zodToOpenApiSchema(schema);
    expect(second.type).toBe('object');
    expect(
      (
        (second.properties as Record<string, Record<string, unknown>>).nested.properties as Record<
          string,
          Record<string, unknown>
        >
      ).tag.type,
    ).toBe('string');
  });

  it('preserves Date and custom toJSON defaults instead of collapsing them to empty objects', () => {
    const fixedDate = new Date('2026-01-01T00:00:00.000Z');
    const dateSchema = z.object({
      at: z.coerce.date().default(fixedDate),
    });

    const json = zodToOpenApiSchema(dateSchema);
    const props = json.properties as Record<string, Record<string, unknown>>;
    expect(props.at.default).toEqual(fixedDate);
    expect(JSON.parse(JSON.stringify(json)).properties.at.default).toBe('2026-01-01T00:00:00.000Z');

    // Also verify schema-params cloning preserves Date and custom toJSON defaults.
    const body = buildRequestBodySchema(dateSchema, '/events');
    const bodyProps = body.properties as Record<string, Record<string, unknown>>;
    expect(bodyProps.at.default).toBeInstanceOf(Date);
    expect((bodyProps.at.default as Date).toISOString()).toBe('2026-01-01T00:00:00.000Z');
    expect(bodyProps.at.default).not.toBe(fixedDate);

    class CustomToken {
      toJSON() {
        return { kind: 'custom', value: 'abc' };
      }
    }
    const cloned = cloneJsonSchema({ default: new CustomToken(), at: fixedDate });
    expect(cloned.default).toEqual({ kind: 'custom', value: 'abc' });
    expect(cloned.at).toBeInstanceOf(Date);
    expect((cloned.at as Date).toISOString()).toBe('2026-01-01T00:00:00.000Z');
    expect(cloned.at).not.toBe(fixedDate);
  });

  it('bypasses cache for dynamic defaults (functions), z.lazy(), ZodEffects, and accessor-backed ZodObject shapes', () => {
    // 1. Function default (counter) must re-evaluate on every conversion.
    let counter = 0;
    const fnDefaultSchema = z.object({
      seq: z.number().default(() => {
        counter += 1;
        return counter;
      }),
    });
    const firstFn = zodToOpenApiSchema(fnDefaultSchema);
    const secondFn = zodToOpenApiSchema(fnDefaultSchema);
    const firstSeq = (firstFn.properties as Record<string, Record<string, unknown>>).seq.default;
    const secondSeq = (secondFn.properties as Record<string, Record<string, unknown>>).seq.default;
    expect(typeof firstSeq).toBe('number');
    expect(typeof secondSeq).toBe('number');
    expect(secondSeq).not.toBe(firstSeq);

    // 2. z.lazy() must reflect runtime changes.
    let mode: 'a' | 'b' = 'a';
    const lazySchema = z.lazy(() =>
      mode === 'a' ? z.object({ a: z.string() }) : z.object({ b: z.number() }),
    );
    const lazy1 = zodToOpenApiSchema(lazySchema);
    expect(Object.keys((lazy1.properties ?? {}) as object)).toEqual(['a']);
    mode = 'b';
    const lazy2 = zodToOpenApiSchema(lazySchema);
    expect(Object.keys((lazy2.properties ?? {}) as object)).toEqual(['b']);

    // 3. Accessor-backed ZodObject shape must bypass cache.
    let useNumber = false;
    const dynamicShape: Record<string, z.ZodTypeAny> = {};
    Object.defineProperty(dynamicShape, 'value', {
      enumerable: true,
      get() {
        return useNumber ? z.number() : z.string();
      },
    });
    const dynamicObjSchema = z.object(dynamicShape);
    const dyn1 = zodToOpenApiSchema(dynamicObjSchema);
    expect((dyn1.properties as Record<string, Record<string, unknown>>).value.type).toBe('string');
    useNumber = true;
    const dyn2 = zodToOpenApiSchema(dynamicObjSchema);
    expect((dyn2.properties as Record<string, Record<string, unknown>>).value.type).toBe('number');
  });

  it('invalidates cached entries when z.late.object(() => currentShape) replaces its shape', () => {
    let currentShape: z.ZodRawShape = { a: z.string() };
    const lateSchema = z.late.object(() => currentShape);
    const wrappedSchema = z.object({ nested: lateSchema });

    const firstDirect = zodToOpenApiSchema(lateSchema);
    expect(Object.keys((firstDirect.properties ?? {}) as object)).toEqual(['a']);
    const firstBody = buildRequestBodySchema(lateSchema, '/items');
    expect(Object.keys((firstBody.properties ?? {}) as object)).toEqual(['a']);
    const firstWrapped = zodToOpenApiSchema(wrappedSchema);
    expect(
      Object.keys(
        ((firstWrapped.properties as Record<string, Record<string, unknown>>).nested.properties ??
          {}) as object,
      ),
    ).toEqual(['a']);

    // Replace currentShape with different keys and schema types.
    currentShape = { b: z.number(), c: z.boolean() };

    const secondDirect = zodToOpenApiSchema(lateSchema);
    expect(Object.keys((secondDirect.properties ?? {}) as object)).toEqual(['b', 'c']);
    expect((secondDirect.properties as Record<string, Record<string, unknown>>).b.type).toBe(
      'number',
    );
    const secondBody = buildRequestBodySchema(lateSchema, '/items');
    expect(Object.keys((secondBody.properties ?? {}) as object)).toEqual(['b', 'c']);
    const secondWrapped = zodToOpenApiSchema(wrappedSchema);
    expect(
      Object.keys(
        ((secondWrapped.properties as Record<string, Record<string, unknown>>).nested.properties ??
          {}) as object,
      ),
    ).toEqual(['b', 'c']);

    // Same key name with a different field schema reference must also invalidate the cache.
    currentShape = { b: z.string(), c: z.boolean() };
    const thirdDirect = zodToOpenApiSchema(lateSchema);
    expect((thirdDirect.properties as Record<string, Record<string, unknown>>).b.type).toBe(
      'string',
    );
  });

  it('preserves non-enumerable toJSON(key) on plain-object defaults and guards self-returning toJSON', () => {
    const plainDefault: Record<string, unknown> = { raw: 'ignored' };
    Object.defineProperty(plainDefault, 'toJSON', {
      enumerable: false,
      value(key: string) {
        return { serializedKey: key, status: 'ok' };
      },
    });
    const schema = z.object({
      cfg: z.record(z.unknown()).default(plainDefault),
    });

    const direct = zodToOpenApiSchema(schema);
    const body = buildRequestBodySchema(schema, '/configs');

    // Direct conversion and generated OpenAPI request body must serialize identically.
    expect(JSON.parse(JSON.stringify(body)).properties.cfg.default).toEqual({
      serializedKey: 'default',
      status: 'ok',
    });
    expect(JSON.parse(JSON.stringify(body)).properties).toEqual(
      JSON.parse(JSON.stringify(direct)).properties,
    );

    // Self-returning toJSON() must not recurse infinitely and must match JSON.stringify.
    const selfReturning: Record<string, unknown> = {
      x: 1,
      toJSON() {
        return this;
      },
    };
    const clonedSelf = cloneJsonSchema({ item: selfReturning });
    expect(JSON.parse(JSON.stringify(clonedSelf))).toEqual({ item: { x: 1 } });
  });

  it('pins z.late.object() shapes to a single shape() read per conversion even when shape() flips on every call', () => {
    let calls = 0;
    const flipping = z.late.object(() => {
      calls += 1;
      return calls % 2 === 1 ? { odd: z.string() } : { even: z.number() };
    });

    const first = zodToOpenApiSchema(flipping);
    expect(calls).toBe(1);
    expect(Object.keys((first.properties ?? {}) as object)).toEqual(['odd']);

    // Second call reads shape() once (invalidating the cache and building with that same read).
    const second = zodToOpenApiSchema(flipping);
    expect(calls).toBe(2);
    expect(Object.keys((second.properties ?? {}) as object)).toEqual(['even']);

    // Shared z.late.object() behind an uncacheable sibling (ZodDefault) still reads shape() once.
    let siblingCalls = 0;
    const sharedLate = z.late.object(() => {
      siblingCalls += 1;
      return siblingCalls % 2 === 1 ? { odd: z.string() } : { even: z.number() };
    });
    const withDefault = z.object({
      x: z.string().default('a'),
      a: sharedLate,
      b: sharedLate,
    });
    const convertedWithDefault = zodToOpenApiSchema(withDefault);
    expect(siblingCalls).toBe(1);
    const props = convertedWithDefault.properties as Record<string, Record<string, unknown>>;
    expect(props.a).toEqual(props.b);
    expect(Object.keys((props.a?.properties ?? {}) as object)).toEqual(['odd']);

    // Shared alternating z.lazy() getter also runs once per conversion and stays consistent.
    let lazyCalls = 0;
    const sharedLazy = z.lazy(() => {
      lazyCalls += 1;
      return lazyCalls % 2 === 1 ? z.string() : z.number();
    });
    const withLazy = z.object({
      a: sharedLazy,
      b: sharedLazy,
    });
    const convertedWithLazy = zodToOpenApiSchema(withLazy);
    expect(lazyCalls).toBe(1);
    const lazyProps = convertedWithLazy.properties as Record<string, Record<string, unknown>>;
    expect(lazyProps.a).toEqual(lazyProps.b);
    expect(lazyProps.a?.type).toBe('string');

    // Wrapped z.lazy() (e.g. .nullable(), .readonly(), nested z.lazy()) runs once and keeps required metadata consistent.
    let wrappedLazyCalls = 0;
    const altLazy = z.lazy(() => {
      wrappedLazyCalls += 1;
      return wrappedLazyCalls % 2 === 1 ? z.string().optional() : z.number();
    });
    const withWrappedLazy = z.object({
      a: altLazy.nullable(),
      b: altLazy.nullable(),
    });
    const convertedWrapped = zodToOpenApiSchema(withWrappedLazy);
    expect(wrappedLazyCalls).toBe(1);
    expect(convertedWrapped.required).toBeUndefined();

    // Accessor-backed shape property is read once per conversion, and inherited enumerable fields are preserved.
    let accessorReads = 0;
    const shapeProto = { inherited: z.boolean() };
    const accessorShape = Object.create(shapeProto) as Record<string, z.ZodTypeAny>;
    Object.defineProperty(accessorShape, 'dyn', {
      enumerable: true,
      get() {
        accessorReads += 1;
        return z.string();
      },
    });
    const accessorSchema = z.late.object(() => accessorShape);
    const convertedAccessor = zodToOpenApiSchema(accessorSchema);
    expect(accessorReads).toBe(1);
    expect(Object.keys((convertedAccessor.properties ?? {}) as object)).toEqual(
      expect.arrayContaining(['dyn', 'inherited']),
    );

    // Shared alternating z.lazy() nested inside a defaulted ZodObject runs once per conversion.
    let nestedDefaultLazyCalls = 0;
    const nestedLazy = z.lazy(() => {
      nestedDefaultLazyCalls += 1;
      return nestedDefaultLazyCalls % 2 === 1 ? z.string().optional() : z.number();
    });
    const withNestedDefaultObj = z.object({
      wrapped: z.object({ inner: nestedLazy }).default({}),
      sibling: nestedLazy,
    });
    const convertedNestedDefault = zodToOpenApiSchema(withNestedDefaultObj);
    expect(nestedDefaultLazyCalls).toBe(1);
    const wrappedProps = convertedNestedDefault.properties as Record<
      string,
      Record<string, unknown>
    >;
    expect(wrappedProps.sibling?.type).toBe('string');
    expect(
      (wrappedProps.wrapped?.properties as Record<string, Record<string, unknown>>)?.inner?.type,
    ).toBe('string');

    // Shared accessor-backed object used directly and through z.record() reads its getter once.
    let sharedObjReads = 0;
    const sharedAccessorShape: Record<string, z.ZodTypeAny> = {};
    Object.defineProperty(sharedAccessorShape, 'dyn', {
      enumerable: true,
      get() {
        sharedObjReads += 1;
        return sharedObjReads === 1 ? z.string() : z.number();
      },
    });
    const sharedChild = z.late.object(() => sharedAccessorShape);
    const convertedSharedObj = zodToOpenApiSchema(
      z.object({ a: sharedChild, b: z.record(sharedChild) }),
    );
    expect(sharedObjReads).toBe(1);
    const sharedObjProps = convertedSharedObj.properties as Record<string, Record<string, unknown>>;
    expect(
      (sharedObjProps.a?.properties as Record<string, Record<string, unknown>>)?.dyn?.type,
    ).toBe('string');
    expect(
      (
        (sharedObjProps.b?.additionalProperties as Record<string, unknown>)?.properties as Record<
          string,
          Record<string, unknown>
        >
      )?.dyn?.type,
    ).toBe('string');

    // Shared alternating z.lazy() under defaulted tuple, record, and catchall runs once.
    let containerLazyCalls = 0;
    const containerLazy = z.lazy(() => {
      containerLazyCalls += 1;
      return containerLazyCalls === 1 ? z.string().optional() : z.number();
    });
    const convertedContainers = zodToOpenApiSchema(
      z.object({
        tup: z.tuple([containerLazy]).default([undefined]),
        rec: z.record(containerLazy).default({}),
        cat: z.object({}).catchall(containerLazy).default({}),
        sib: containerLazy,
      }),
    );
    expect(containerLazyCalls).toBe(1);
    expect((convertedContainers.required as string[] | undefined) ?? []).not.toContain('sib');

    // Mutually recursive z.late.object() and recursive record/array roots match direct
    // zodToJsonSchema structure without expanding an extra level.
    const recA: z.ZodTypeAny = z.late.object(() => ({ b: recB.optional() }));
    const recB: z.ZodTypeAny = z.late.object(() => ({ c: recC.optional() }));
    const recC: z.ZodTypeAny = z.late.object(() => ({ a: recA.optional() }));
    const convertedRec = zodToOpenApiSchema(recA);
    expect(convertedRec).toEqual({
      type: 'object',
      properties: {
        b: {
          type: 'object',
          properties: {
            c: {
              type: 'object',
              properties: { a: {} },
              additionalProperties: false,
            },
          },
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    });

    const node: z.ZodTypeAny = z.late.object(() => ({ children: family }));
    const family: z.ZodTypeAny = z.record(node);
    expect(zodToOpenApiSchema(family)).toEqual({
      type: 'object',
      additionalProperties: {
        type: 'object',
        properties: { children: {} },
        required: ['children'],
        additionalProperties: false,
      },
    });
  });

  it('invalidates cached OpenAPI schemas when ZodNativeEnum, ZodEnum, ZodUnion, or ZodTuple collections are mutated', () => {
    const nativeEnumObj: Record<string, string> = { A: 'a', B: 'b' };
    const nativeSchema = z.object({ choice: z.nativeEnum(nativeEnumObj) });
    const n1 = zodToOpenApiSchema(nativeSchema);
    expect((n1.properties as Record<string, { enum?: unknown[] }>).choice?.enum).toEqual([
      'a',
      'b',
    ]);

    nativeEnumObj.C = 'c';
    const n2 = zodToOpenApiSchema(nativeSchema);
    expect((n2.properties as Record<string, { enum?: unknown[] }>).choice?.enum).toEqual([
      'a',
      'b',
      'c',
    ]);

    const enumValues = ['x', 'y'] as [string, ...string[]];
    const enumSchema = z.object({ tag: z.enum(enumValues) });
    const e1 = zodToOpenApiSchema(enumSchema);
    expect((e1.properties as Record<string, { enum?: unknown[] }>).tag?.enum).toEqual(['x', 'y']);
    enumValues.push('z');
    const e2 = zodToOpenApiSchema(enumSchema);
    expect((e2.properties as Record<string, { enum?: unknown[] }>).tag?.enum).toEqual([
      'x',
      'y',
      'z',
    ]);

    const unionOptions: [z.ZodTypeAny, z.ZodTypeAny, ...z.ZodTypeAny[]] = [z.string(), z.number()];
    const unionSchema = z.object({ val: z.union(unionOptions) });
    const u1 = zodToOpenApiSchema(unionSchema);
    expect((u1.properties as Record<string, { anyOf?: unknown[] }>).val?.anyOf).toHaveLength(2);
    unionOptions.push(z.boolean());
    const u2 = zodToOpenApiSchema(unionSchema);
    expect((u2.properties as Record<string, { anyOf?: unknown[] }>).val?.anyOf).toHaveLength(3);

    const tupleItems: [z.ZodTypeAny, ...z.ZodTypeAny[]] = [z.string()];
    const tupleSchema = z.object({ tup: z.tuple(tupleItems) });
    const t1 = zodToOpenApiSchema(tupleSchema);
    expect((t1.properties as Record<string, { items?: unknown[] }>).tup?.items).toHaveLength(1);
    tupleItems.push(z.number());
    const t2 = zodToOpenApiSchema(tupleSchema);
    expect((t2.properties as Record<string, { items?: unknown[] }>).tup?.items).toHaveLength(2);

    // Date subclass with custom toJSON and boxed primitives preserve JSON serialization parity
    class DateOnly extends Date {
      override toJSON() {
        return this.toISOString().slice(0, 10);
      }
    }
    const defaultDateOnly = new DateOnly(0);
    const dateOnlySchema = z.object({
      day: z.instanceof(DateOnly).default(defaultDateOnly),
      boxedStr: z.any().default(new String('hello')),
      boxedNum: z.any().default(new Number(42)),
      boxedBool: z.any().default(new Boolean(true)),
    });
    const body = buildRequestBodySchema(dateOnlySchema, '/dates');
    const serialized = JSON.parse(JSON.stringify(body));
    expect(serialized.properties.day.default).toBe('1970-01-01');
    expect(serialized.properties.boxedStr.default).toBe('hello');
    expect(serialized.properties.boxedNum.default).toBe(42);
    expect(serialized.properties.boxedBool.default).toBe(true);

    // Date own toISOString override, RegExp enumerable metadata, and boxed Number subclass
    const customIsoDate = new Date(0);
    Object.defineProperty(customIsoDate, 'toISOString', {
      value: () => 'custom-iso',
    });
    const taggedRegex = Object.assign(/abc/, { label: 'pattern-a' });
    class BoxedNumSub extends Number {}
    const edgeDefaultsSchema = z.object({
      d: z.any().default(customIsoDate),
      r: z.any().default(taggedRegex),
      n: z.any().default(new BoxedNumSub(99)),
    });
    const edgeBody = JSON.parse(
      JSON.stringify(buildRequestBodySchema(edgeDefaultsSchema, '/edge')),
    );
    const edgeDirect = JSON.parse(JSON.stringify(zodToOpenApiSchema(edgeDefaultsSchema)));
    expect(edgeBody.properties.d.default).toBe('custom-iso');
    expect(edgeBody.properties.r.default).toEqual({ label: 'pattern-a' });
    expect(edgeBody.properties.n.default).toBe(99);
    expect(edgeBody.properties).toEqual(edgeDirect.properties);

    // R17 #3: toJSON returning Date, overridden Date.getTime(), and boxed subclasses with
    // custom toString()/valueOf() match direct JSON.stringify serialization.
    const dateWithFakeGetTime = new Date(0);
    Object.defineProperty(dateWithFakeGetTime, 'getTime', {
      value: () => 86_400_000,
    });
    class CustomStringBox extends String {
      override toString() {
        return 'custom-str';
      }
    }
    class CustomNumberBox extends Number {
      override valueOf() {
        return 77;
      }
    }
    class CustomBoolBox extends Boolean {
      override valueOf() {
        return false;
      }
    }
    const r17DefaultsSchema = z.object({
      toJsonDate: z.any().default({ toJSON: () => new Date(0) }),
      fakeGetTime: z.any().default(dateWithFakeGetTime),
      strSub: z.any().default(new CustomStringBox('orig')),
      numSub: z.any().default(new CustomNumberBox(1)),
      boolSub: z.any().default(new CustomBoolBox(true)),
    });
    const r17Body = JSON.parse(
      JSON.stringify(buildRequestBodySchema(r17DefaultsSchema, '/r17-edge')),
    );
    const r17Direct = JSON.parse(JSON.stringify(zodToOpenApiSchema(r17DefaultsSchema)));
    expect(r17Body.properties.toJsonDate.default).toEqual({});
    expect(r17Body.properties.fakeGetTime.default).toBe('1970-01-01T00:00:00.000Z');
    expect(r17Body.properties.strSub.default).toBe('custom-str');
    expect(r17Body.properties.numSub.default).toBe(77);
    expect(r17Body.properties.boolSub.default).toBe(true);
    expect(r17Body.properties).toEqual(r17Direct.properties);

    // R17 #5: Reusing a shared static schema across multiple fields remains cached (not a cycle).
    const sharedUuid = z.string().uuid();
    const sharedDagSchema = z.object({
      id: sharedUuid,
      parentId: sharedUuid,
    });
    const dagEntry1 = getCachedOpenApiEntry(sharedDagSchema);
    const dagEntry2 = getCachedOpenApiEntry(sharedDagSchema);
    expect(dagEntry2).toBe(dagEntry1);

    // R18 #4: Nested enumerable `toJSON` returned by an outer `toJSON` is not executed a second time.
    const nestedToJsonSchema = z.object({
      v: z.any().default({
        toJSON: () => ({
          value: 10,
          toJSON: () => 11,
        }),
      }),
    });
    const nestedBody = JSON.parse(
      JSON.stringify(buildRequestBodySchema(nestedToJsonSchema, '/nested-tojson')),
    );
    const nestedDirect = JSON.parse(JSON.stringify(zodToOpenApiSchema(nestedToJsonSchema)));
    expect(nestedBody.properties.v.default).toEqual({ value: 10 });
    expect(nestedBody.properties).toEqual(nestedDirect.properties);

    // R18 #6: Static ZodPromise uses `def.type` and stays cached.
    const promiseSchema = z.object({ p: z.promise(z.string()) });
    const pEntry1 = getCachedOpenApiEntry(promiseSchema);
    const pEntry2 = getCachedOpenApiEntry(promiseSchema);
    expect(pEntry2).toBe(pEntry1);

    // R19 #5: Outer `toJSON()` returning a function with its own `toJSON()` is omitted like JSON.stringify,
    // and cross-realm boxed numbers serialize to their numeric value.
    const fnWithToJson = Object.assign(() => {}, { toJSON: () => 'leaked-fn-tojson' });
    const crossRealmBoxedNum = runInNewContext('new Number(42)');
    const r19ApiSchema = z.object({
      fnRet: z.any().default({ toJSON: () => fnWithToJson }),
      xrNum: z.any().default(crossRealmBoxedNum),
    });
    const r19ApiBody = JSON.parse(JSON.stringify(buildRequestBodySchema(r19ApiSchema, '/r19-api')));
    const r19ApiDirect = JSON.parse(JSON.stringify(zodToOpenApiSchema(r19ApiSchema)));
    expect(r19ApiBody.properties.fnRet.default).toBeUndefined();
    expect(r19ApiBody.properties.xrNum.default).toBe(42);
    expect(r19ApiBody.properties).toEqual(r19ApiDirect.properties);

    // R20 #5: Proxied boxed primitives serialize to `{}` like JSON.stringify instead of throwing.
    const proxiedBoxedNum = new Proxy(new Number(7), {});
    const proxiedBoxedSchema = z.object({
      pNum: z.any().default(proxiedBoxedNum),
    });
    const proxiedBody = JSON.parse(
      JSON.stringify(buildRequestBodySchema(proxiedBoxedSchema, '/r20-proxied-boxed')),
    );
    const proxiedDirect = JSON.parse(JSON.stringify(zodToOpenApiSchema(proxiedBoxedSchema)));
    expect(proxiedBody.properties.pNum.default).toEqual({});
    expect(proxiedBody.properties).toEqual(proxiedDirect.properties);

    // R27 Astra #3: Proxy-backed object shapes and enum arrays bypass caching so Proxy `get`
    // traps are never bypassed by raw descriptor snapshots or stale cached values.
    const proxyShapeTarget = { x: z.string() };
    const proxyShape = new Proxy(proxyShapeTarget, {
      get(target, prop, receiver) {
        if (prop === 'x') return z.number();
        return Reflect.get(target, prop, receiver);
      },
    });
    const proxyShapeSchema = z.object(proxyShape);
    const proxyShapeOut = zodToOpenApiSchema(proxyShapeSchema);
    expect((proxyShapeOut.properties as Record<string, { type?: string }>).x?.type).toBe('number');

    let enumChoice = 'alpha';
    const proxyEnumArr = new Proxy(['alpha', 'beta'] as [string, ...string[]], {
      get(target, prop, receiver) {
        if (prop === '0') return enumChoice;
        return Reflect.get(target, prop, receiver);
      },
    });
    const proxyEnumSchema = z.object({ choice: z.enum(proxyEnumArr) });
    const proxyEnum1 = zodToOpenApiSchema(proxyEnumSchema);
    expect((proxyEnum1.properties as Record<string, { enum?: unknown[] }>).choice?.enum).toEqual([
      'alpha',
      'beta',
    ]);
    enumChoice = 'gamma';
    const proxyEnum2 = zodToOpenApiSchema(proxyEnumSchema);
    expect((proxyEnum2.properties as Record<string, { enum?: unknown[] }>).choice?.enum).toEqual([
      'gamma',
      'beta',
    ]);

    // R28 Astra #3: Proxy-wrapped Zod field with dynamic `_def` bypasses caching.
    let dynamicField: z.ZodTypeAny = z.string();
    const proxiedField = new Proxy(z.string(), {
      get(_target, prop, receiver) {
        if (prop === '_def') return dynamicField._def;
        return Reflect.get(dynamicField, prop, receiver);
      },
    });
    const dynamicProxySchema = z.object({ val: proxiedField });
    const dp1 = zodToOpenApiSchema(dynamicProxySchema);
    expect((dp1.properties as Record<string, { type?: string }>).val?.type).toBe('string');
    dynamicField = z.number();
    const dp2 = zodToOpenApiSchema(dynamicProxySchema);
    expect((dp2.properties as Record<string, { type?: string }>).val?.type).toBe('number');

    // R29 #4 (Astra & Opus): Accessor-backed `_def`, Proxy in schema prototype chain, and
    // mutated leaf constraints (recompiled RegExp, mutated checks, mutated description) never
    // serve stale OpenAPI schemas.
    let curDef: unknown = z.string()._def;
    const accessorDefField = Object.create(Object.getPrototypeOf(z.string()));
    Object.defineProperty(accessorDefField, '_def', {
      configurable: true,
      enumerable: true,
      get: () => curDef,
    });
    const accessorDefSchema = z.object({ val: accessorDefField });
    expect(
      (zodToOpenApiSchema(accessorDefSchema).properties as Record<string, { type?: string }>).val
        ?.type,
    ).toBe('string');
    curDef = z.number()._def;
    expect(
      (zodToOpenApiSchema(accessorDefSchema).properties as Record<string, { type?: string }>).val
        ?.type,
    ).toBe('number');

    const mutableRe = /^foo$/;
    const reSchema = z.object({ code: z.string().regex(mutableRe).describe('first') });
    const reOut1 = zodToOpenApiSchema(reSchema);
    expect(
      (reOut1.properties as Record<string, { pattern?: string; description?: string }>).code,
    ).toMatchObject({ pattern: '^foo$', description: 'first' });
    // Recompile the regex in-place and update description on `_def`.
    (mutableRe as unknown as { compile: (p: string, f?: string) => void }).compile('^bar$');
    const reOut2 = zodToOpenApiSchema(reSchema);
    expect(
      (reOut2.properties as Record<string, { pattern?: string; description?: string }>).code
        ?.pattern,
    ).toBe('^bar$');
    (reSchema.shape.code._def as { description?: string }).description = 'second';
    const reOut3 = zodToOpenApiSchema(reSchema);
    expect(
      (reOut3.properties as Record<string, { pattern?: string; description?: string }>).code
        ?.description,
    ).toBe('second');

    // R30 #4 (Astra): RegExp with throwing own `global`/`ignoreCase` getter bypasses cache
    // without invoking `.flags` during initial or subsequent conversions.
    let flagGetterCalls = 0;
    const trickyRe = /^ok$/;
    Object.defineProperty(trickyRe, 'global', {
      configurable: true,
      get() {
        flagGetterCalls += 1;
        throw new Error('global getter must not run');
      },
    });
    const trickyReSchema = z.object({ code: z.string().regex(trickyRe) });
    const trickyOut1 = zodToOpenApiSchema(trickyReSchema);
    const trickyOut2 = zodToOpenApiSchema(trickyReSchema);
    expect(flagGetterCalls).toBe(0);
    expect((trickyOut1.properties as Record<string, { pattern?: string }>).code?.pattern).toBe(
      '^ok$',
    );
    expect((trickyOut2.properties as Record<string, { pattern?: string }>).code?.pattern).toBe(
      '^ok$',
    );

    // R30 #5 (Astra): Leaf schema with dynamic own `isOptional()` override bypasses cache so
    // `required` updates when `isOptional()` flips.
    let optFlag = false;
    const dynOptField = z.string();
    (dynOptField as unknown as { isOptional: () => boolean }).isOptional = () => optFlag;
    const dynOptSchema = z.object({ tag: dynOptField });
    expect(zodToOpenApiSchema(dynOptSchema).required).toEqual(['tag']);
    optFlag = true;
    expect(zodToOpenApiSchema(dynOptSchema).required).toBeUndefined();

    // R31 #2 & #3 (Astra): Custom bound `isOptional()` on leaf, callable-Proxy `isOptional`
    // with throwing `name` getter, and dynamic own `isOptional()` on a nested `z.object()`
    // all stay fresh and never lose instance overrides during container rebuilding.
    let boundFlag = false;
    const boundOptField = z.string();
    function isOptional() {
      return boundFlag;
    }
    (boundOptField as unknown as { isOptional: () => boolean }).isOptional =
      isOptional.bind(boundOptField);
    const boundOptSchema = z.object({ b: boundOptField });
    expect(zodToOpenApiSchema(boundOptSchema).required).toEqual(['b']);
    boundFlag = true;
    expect(zodToOpenApiSchema(boundOptSchema).required).toBeUndefined();

    let proxyNameCalls = 0;
    const proxyOptField = z.string();
    (proxyOptField as unknown as { isOptional: () => boolean }).isOptional = new Proxy(
      () => false,
      {
        get(target, prop, receiver) {
          if (prop === 'name') {
            proxyNameCalls += 1;
            throw new Error('callable proxy name getter must not run');
          }
          return Reflect.get(target, prop, receiver);
        },
      },
    );
    const proxyOptSchema = z.object({ p: proxyOptField });
    expect(zodToOpenApiSchema(proxyOptSchema).required).toEqual(['p']);
    expect(proxyNameCalls).toBe(0);

    let nestedOptFlag = false;
    const nestedObj = z.object({ inner: z.string() });
    (nestedObj as unknown as { isOptional: () => boolean }).isOptional = () => nestedOptFlag;
    const parentOfNested = z.object({ child: nestedObj });
    expect(zodToOpenApiSchema(parentOfNested).required).toEqual(['child']);
    nestedOptFlag = true;
    expect(zodToOpenApiSchema(parentOfNested).required).toBeUndefined();

    // R32 #1 & #2 (Astra & Opus):
    // (a) Container schemas (array, union, record, etc.) preserve bound/Proxy `isOptional`
    //     and custom `safeParse` overrides without reading `.name`.
    // (b) Stateful `isOptional = () => ++calls === 2` runs ONCE per conversion and never
    //     diverges between guard recording and schema emission.
    let arrBoundFlag = false;
    const boundArr = z.array(z.string());
    function arrOpt() {
      return arrBoundFlag;
    }
    (boundArr as unknown as { isOptional: () => boolean }).isOptional = arrOpt.bind(boundArr);
    const arrSchema = z.object({ x: boundArr, y: z.string() });
    expect(zodToOpenApiSchema(arrSchema).required).toEqual(['x', 'y']);
    arrBoundFlag = true;
    expect(zodToOpenApiSchema(arrSchema).required).toEqual(['y']);

    let proxyArrNameCalls = 0;
    const proxyArr = z.array(z.object({ k: z.string() }));
    (proxyArr as unknown as { isOptional: () => boolean }).isOptional = new Proxy(() => true, {
      get(target, prop, receiver) {
        if (prop === 'name') {
          proxyArrNameCalls += 1;
          throw new Error('array proxy name getter must not run');
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const proxyArrParent = z.object({ items: proxyArr, y: z.string() });
    expect(zodToOpenApiSchema(proxyArrParent).required).toEqual(['y']);
    expect(proxyArrNameCalls).toBe(0);

    let statefulOptCalls = 0;
    const statefulField = z.string();
    (statefulField as unknown as { isOptional: () => boolean }).isOptional = () =>
      ++statefulOptCalls === 2;
    const statefulSchema = z.object({ s: statefulField });
    expect(zodToOpenApiSchema(statefulSchema).required).toEqual(['s']);
    expect(statefulOptCalls).toBe(1);
    expect(zodToOpenApiSchema(statefulSchema).required).toBeUndefined();
    expect(statefulOptCalls).toBe(2);
    expect(zodToOpenApiSchema(statefulSchema).required).toEqual(['s']);
    expect(statefulOptCalls).toBe(3);

    // R33 #2–#4 (Astra & Opus):
    // (a) Branded `z.lazy()` resolves once per conversion (matching unbranded sibling)
    // (b) Custom `isOptional` / `safeParse` overrides on wrappers (nullable/union/effects)
    //     are preserved even when cache is bypassed by a defaulted sibling
    // (c) Wrapper subclasses with custom constructor signatures do not crash
    // (d) Throwing `isOptional()` runs once per conversion and treats field as optional
    {
      let lazyIdx = 0;
      const altLazy = z.lazy(() => (lazyIdx++ % 2 === 0 ? z.string().optional() : z.number()));
      const brandedLazySchema = z.object({ a: altLazy.brand<'B'>(), b: altLazy });
      const brOut = zodToOpenApiSchema(brandedLazySchema);
      expect(lazyIdx).toBe(1);
      expect(brOut.required).toBeUndefined();
      expect((brOut.properties as Record<string, { type?: string }>).a?.type).toBe('string');
      expect((brOut.properties as Record<string, { type?: string }>).b?.type).toBe('string');
    }

    {
      const nUnion = z.union([z.lazy(() => z.object({ k: z.string() })), z.string()]);
      (nUnion as unknown as { isOptional: () => boolean }).isOptional = () => true;
      expect(zodToOpenApiSchema(z.object({ x: nUnion, y: z.string() })).required).toEqual(['y']);

      const nNull = z.object({ k: z.string() }).nullable();
      function isOptional() {
        return true;
      }
      (nNull as unknown as { isOptional: () => boolean }).isOptional = isOptional.bind(nNull);
      const bypassParent = z.object({
        d: z.string().default(() => 'v'),
        x: nNull,
        y: z.string(),
      });
      expect(zodToOpenApiSchema(bypassParent).required).toEqual(['y']);

      const effObj = z.object({ k: z.string() }).refine(() => true);
      (effObj as unknown as { safeParse: (v: unknown) => { success: boolean } }).safeParse =
        () => ({
          success: true,
        });
      const effParent = z.object({
        d: z.string().default(() => 'v'),
        e: effObj,
        y: z.string(),
      });
      expect(zodToOpenApiSchema(effParent).required).toEqual(['y']);
    }

    {
      class NullableWithMeta<T extends z.ZodTypeAny> extends z.ZodNullable<T> {
        readonly meta: string;
        constructor(inner: T, meta: string) {
          super({ innerType: inner, typeName: z.ZodFirstPartyTypeKind.ZodNullable });
          this.meta = meta;
        }
      }
      const subNullable = new NullableWithMeta(z.object({ a: z.string() }), 'm');
      const subOut = zodToOpenApiSchema(subNullable);
      expect(subOut).toBeDefined();
      expect(subNullable.meta).toBe('m');
    }

    {
      let throwCalls = 0;
      const throwField = z.string();
      (throwField as unknown as { isOptional: () => boolean }).isOptional = () => {
        throwCalls += 1;
        if (throwCalls === 1) throw new Error('first call throws');
        return false;
      };
      const throwSchema = z.object({ t: throwField, y: z.string() });
      expect(zodToOpenApiSchema(throwSchema).required).toEqual(['y']);
      expect(throwCalls).toBe(1);
    }

    // R34 #3–#5 (Astra & Opus):
    // (a) Bound custom `isOptional` on refine/nullable/branded around `z.lazy()` is preserved
    // (b) Subclasses with `#private` fields do not throw `TypeError` or lose required status
    // (c) Pre-parsed `ZodObject` clears `_cached` on clone so shared `z.lazy()` still pins
    // (d) Throwing `isOptional` on shared fields after a defaulted sibling still runs once
    {
      function isOptional() {
        return true;
      }
      const refinedWithBound = z.object({ k: z.string() }).refine(() => true);
      (refinedWithBound as unknown as { isOptional: () => boolean }).isOptional =
        isOptional.bind(refinedWithBound);
      expect(zodToOpenApiSchema(z.object({ x: refinedWithBound, y: z.string() })).required).toEqual(
        ['y'],
      );

      const lazyBrandedWithBound = z.lazy(() => z.string()).brand<'B'>();
      (lazyBrandedWithBound as unknown as { isOptional: () => boolean }).isOptional =
        isOptional.bind(lazyBrandedWithBound);
      expect(
        zodToOpenApiSchema(z.object({ x: lazyBrandedWithBound, y: z.string() })).required,
      ).toEqual(['y']);

      class PrivateFieldNullable<T extends z.ZodTypeAny> extends z.ZodNullable<T> {
        #required = true;
        override isOptional(): boolean {
          return !this.#required;
        }
      }
      const privSub = new PrivateFieldNullable({
        innerType: z.lazy(() => z.string()),
        typeName: z.ZodFirstPartyTypeKind.ZodNullable,
      });
      expect(zodToOpenApiSchema(z.object({ f: privSub, g: z.string() })).required).toEqual([
        'f',
        'g',
      ]);

      let preParsedLazyCalls = 0;
      const preParsedLazy = z.lazy(() => {
        preParsedLazyCalls += 1;
        return preParsedLazyCalls % 2 === 1 ? z.string().optional() : z.number();
      });
      const innerPreParsedObj = z.object({ inner: preParsedLazy });
      // Populate `innerPreParsedObj._cached` BEFORE converting
      innerPreParsedObj.safeParse({});
      preParsedLazyCalls = 0;
      const preParsedRes = zodToOpenApiSchema(
        z.object({ wrapped: innerPreParsedObj.default({}), sibling: preParsedLazy }),
      );
      expect(preParsedLazyCalls).toBe(1);
      expect((preParsedRes.properties as Record<string, { type?: string }>).sibling?.type).toBe(
        'string',
      );

      let orderThrowCalls = 0;
      const sharedThrowField = z.string();
      (sharedThrowField as unknown as { isOptional: () => boolean }).isOptional = () => {
        orderThrowCalls += 1;
        if (orderThrowCalls === 1) throw new Error('throws once');
        return false;
      };
      const orderSchema = z.object({
        d: z.string().default('v'),
        x: sharedThrowField,
        y: sharedThrowField,
      });
      expect(zodToOpenApiSchema(orderSchema).required).toBeUndefined();
      expect(orderThrowCalls).toBe(1);
    }
  });
});
