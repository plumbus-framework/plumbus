import { types as nodeTypes } from 'node:util';
import { z } from 'zod';
import { ignoreOverride, parseDef, zodToJsonSchema } from 'zod-to-json-schema';

/** Live shape guard checked on cache hits to catch `z.late.object()` or mutated shapes. */
interface ObjectShapeGuard {
  def: z.ZodObjectDef;
  expectedFields: readonly [string, unknown][];
  expectedOptionals: readonly boolean[];
}

/** Live collection/def guard checked on cache hits to catch mutated backing values or leaf defs. */
type CollectionGuard =
  | {
      kind: 'array';
      ref: unknown[];
      expected: readonly unknown[];
    }
  | {
      kind: 'record';
      ref: Record<string, unknown>;
      expected: readonly [string, unknown][];
    }
  | {
      kind: 'schemaDef';
      schema: object;
      def: Record<string, unknown>;
      proto: object | null;
      isOptionalFn: unknown;
      safeParseFn: unknown;
    }
  | {
      kind: 'regexp';
      ref: RegExp;
      source: string;
      flags: string;
    };

function hasProxyInProtoChain(value: object): boolean {
  let cur: object | null = value;
  while (cur !== null) {
    if (nodeTypes.isProxy(cur)) return true;
    cur = Object.getPrototypeOf(cur);
  }
  return false;
}

function getBoundSchemaMethod(
  schema: object,
  key: 'isOptional' | 'safeParse',
): { ok: true; fn: unknown } | { ok: false } {
  const desc = Object.getOwnPropertyDescriptor(schema, key);
  if (desc === undefined) return { ok: true, fn: undefined };
  if (desc.get !== undefined || desc.set !== undefined) return { ok: false };
  if (typeof desc.value !== 'function' || hasProxyInProtoChain(desc.value as object)) {
    return { ok: false };
  }
  return { ok: true, fn: desc.value };
}

/** Per conversion, reuse every shape read by a live guard, including on invalidation. */
type ShapeSnapshots = Map<z.ZodTypeDef, z.ZodRawShape>;

/** Per conversion, reuse every `isOptional()` result read by a live guard, including on invalidation. */
type OptionalSnapshotResult = { ok: true; optional: boolean } | { ok: false; error: unknown };
type OptionalSnapshots = Map<object, OptionalSnapshotResult>;

function readShape(def: z.ZodObjectDef, snapshots: ShapeSnapshots): z.ZodRawShape {
  const previous = snapshots.get(def);
  if (previous !== undefined) return previous;
  const shape = def.shape();
  snapshots.set(def, shape);
  return shape;
}

function readOptional(
  field: unknown,
  optionalSnapshots: OptionalSnapshots,
): { ok: true; optional: boolean } | { ok: false } {
  if (field === null || typeof field !== 'object') return { ok: false };
  const existing = optionalSnapshots.get(field);
  if (existing !== undefined) return existing.ok ? existing : { ok: false };
  try {
    const optional = Boolean((field as z.ZodTypeAny).isOptional());
    optionalSnapshots.set(field, { ok: true, optional });
    return { ok: true, optional };
  } catch (error) {
    optionalSnapshots.set(field, { ok: false, error });
    return { ok: false };
  }
}

/** @internal Cached schema conversion + pre-indexed object metadata. */
export interface CachedOpenApiSchemaEntry {
  schema: Record<string, unknown>;
  properties?: Record<string, Record<string, unknown>>;
  requiredSet?: ReadonlySet<string>;
  /** @internal Live shape guards validated on every cache hit. */
  shapeGuards?: readonly ObjectShapeGuard[];
  /** @internal Live collection guards validated on every cache hit. */
  collectionGuards?: readonly CollectionGuard[];
}

const openApiSchemaCache = new WeakMap<z.ZodTypeAny, CachedOpenApiSchemaEntry>();

const STATIC_LEAF_TYPE_NAMES = new Set<string>([
  'ZodString',
  'ZodNumber',
  'ZodNaN',
  'ZodBigInt',
  'ZodBoolean',
  'ZodDate',
  'ZodSymbol',
  'ZodUndefined',
  'ZodNull',
  'ZodAny',
  'ZodUnknown',
  'ZodNever',
  'ZodVoid',
  'ZodLiteral',
]);

function snapshotPlainArray(arr: unknown): unknown[] | null {
  if (
    !Array.isArray(arr) ||
    nodeTypes.isProxy(arr) ||
    Object.getPrototypeOf(arr) !== Array.prototype ||
    Object.getOwnPropertyDescriptor(arr, Symbol.iterator) !== undefined
  ) {
    return null;
  }
  const len = arr.length;
  const expected: unknown[] = new Array(len);
  for (let i = 0; i < len; i++) {
    const desc = Object.getOwnPropertyDescriptor(arr, i);
    if (!desc || !desc.enumerable || desc.get !== undefined || desc.set !== undefined) {
      return null;
    }
    expected[i] = desc.value;
  }
  return expected;
}

function snapshotPlainRecord(value: unknown): [string, unknown][] | null {
  if (value === null || typeof value !== 'object' || nodeTypes.isProxy(value)) return null;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return null;
  if (Object.getOwnPropertySymbols(value).length > 0) return null;
  const keys = Object.getOwnPropertyNames(value);
  const expected: [string, unknown][] = [];
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (key === undefined) return null;
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (!desc || !desc.enumerable || desc.get !== undefined || desc.set !== undefined) {
      return null;
    }
    expected.push([key, desc.value]);
  }
  return expected;
}

function areCollectionGuardsValid(guards: readonly CollectionGuard[] | undefined): boolean {
  if (guards === undefined || guards.length === 0) return true;
  for (let i = 0; i < guards.length; i++) {
    const guard = guards[i];
    if (guard === undefined) continue;
    if (guard.kind === 'array') {
      const arr = guard.ref;
      if (
        nodeTypes.isProxy(arr) ||
        Object.getPrototypeOf(arr) !== Array.prototype ||
        Object.getOwnPropertyDescriptor(arr, Symbol.iterator) !== undefined ||
        arr.length !== guard.expected.length
      ) {
        return false;
      }
      for (let j = 0; j < guard.expected.length; j++) {
        const desc = Object.getOwnPropertyDescriptor(arr, j);
        if (
          !desc ||
          !desc.enumerable ||
          desc.get !== undefined ||
          desc.set !== undefined ||
          !Object.is(desc.value, guard.expected[j])
        ) {
          return false;
        }
      }
    } else if (guard.kind === 'record') {
      const obj = guard.ref;
      if (nodeTypes.isProxy(obj)) return false;
      const proto = Object.getPrototypeOf(obj);
      if (proto !== Object.prototype && proto !== null) return false;
      if (Object.getOwnPropertySymbols(obj).length > 0) return false;
      const keys = Object.getOwnPropertyNames(obj);
      if (keys.length !== guard.expected.length) return false;
      for (let j = 0; j < guard.expected.length; j++) {
        const pair = guard.expected[j];
        if (pair === undefined || keys[j] !== pair[0]) return false;
        const desc = Object.getOwnPropertyDescriptor(obj, pair[0]);
        if (
          !desc ||
          !desc.enumerable ||
          desc.get !== undefined ||
          desc.set !== undefined ||
          !Object.is(desc.value, pair[1])
        ) {
          return false;
        }
      }
    } else if (guard.kind === 'schemaDef') {
      if (
        hasProxyInProtoChain(guard.schema) ||
        Object.getPrototypeOf(guard.schema) !== guard.proto
      ) {
        return false;
      }
      const optDesc = Object.getOwnPropertyDescriptor(guard.schema, 'isOptional');
      if (
        optDesc !== undefined &&
        (optDesc.get !== undefined ||
          optDesc.set !== undefined ||
          optDesc.value !== guard.isOptionalFn)
      ) {
        return false;
      }
      if (optDesc === undefined && guard.isOptionalFn !== undefined) return false;
      const spDesc = Object.getOwnPropertyDescriptor(guard.schema, 'safeParse');
      if (
        spDesc !== undefined &&
        (spDesc.get !== undefined || spDesc.set !== undefined || spDesc.value !== guard.safeParseFn)
      ) {
        return false;
      }
      if (spDesc === undefined && guard.safeParseFn !== undefined) return false;
      const defDesc = Object.getOwnPropertyDescriptor(guard.schema, '_def');
      if (
        !defDesc ||
        defDesc.get !== undefined ||
        defDesc.set !== undefined ||
        defDesc.value !== guard.def
      ) {
        return false;
      }
    } else {
      const re = guard.ref;
      if (
        hasProxyInProtoChain(re) ||
        Object.getPrototypeOf(re) !== RegExp.prototype ||
        Object.getOwnPropertySymbols(re).length > 0 ||
        Object.getOwnPropertyNames(re).length !== 1 ||
        !Object.hasOwn(re, 'lastIndex')
      ) {
        return false;
      }
      if (re.source !== guard.source || re.flags !== guard.flags) {
        return false;
      }
    }
  }
  return true;
}

const CONSTRAINT_RECORD_KEYS = [
  'minLength',
  'maxLength',
  'exactLength',
  'minSize',
  'maxSize',
] as const;

function snapshotDefConstraints(
  def: Record<string, unknown>,
  collectionGuards: CollectionGuard[],
): boolean {
  if (def.checks !== undefined) {
    const checksExpected = snapshotPlainArray(def.checks);
    if (checksExpected === null) return false;
    collectionGuards.push({
      kind: 'array',
      ref: def.checks as unknown[],
      expected: checksExpected,
    });
    for (let i = 0; i < checksExpected.length; i++) {
      const check = checksExpected[i];
      const checkProps = snapshotPlainRecord(check);
      if (checkProps === null) return false;
      collectionGuards.push({
        kind: 'record',
        ref: check as Record<string, unknown>,
        expected: checkProps,
      });
      for (let j = 0; j < checkProps.length; j++) {
        const val = checkProps[j]?.[1];
        if (val !== null && typeof val === 'object') {
          if (nodeTypes.isRegExp(val)) {
            if (
              hasProxyInProtoChain(val) ||
              Object.getPrototypeOf(val) !== RegExp.prototype ||
              Object.getOwnPropertySymbols(val).length > 0 ||
              Object.getOwnPropertyNames(val).length !== 1 ||
              !Object.hasOwn(val, 'lastIndex')
            ) {
              return false;
            }
            collectionGuards.push({
              kind: 'regexp',
              ref: val,
              source: val.source,
              flags: val.flags,
            });
          } else {
            const nestedProps = snapshotPlainRecord(val);
            if (nestedProps === null) return false;
            collectionGuards.push({
              kind: 'record',
              ref: val as Record<string, unknown>,
              expected: nestedProps,
            });
          }
        }
      }
    }
  }
  for (let i = 0; i < CONSTRAINT_RECORD_KEYS.length; i++) {
    const key = CONSTRAINT_RECORD_KEYS[i] as string;
    const val = def[key];
    if (val != null) {
      const props = snapshotPlainRecord(val);
      if (props === null) return false;
      collectionGuards.push({
        kind: 'record',
        ref: val as Record<string, unknown>,
        expected: props,
      });
    }
  }
  return true;
}

/**
 * Return `true` only when converting `schema` is pure and statically cacheable (subject to
 * live {@link ObjectShapeGuard} and {@link CollectionGuard} checks). Dynamic schemas
 * (`ZodDefault`, `ZodLazy`, `ZodEffects`, `ZodCatch`, `ZodFunction`, accessor-backed or
 * non-plain-prototype shapes/enums, and any unrecognized Zod type) bypass the cache and
 * convert fresh every time.
 */
function isCacheableZodSchema(
  schema: unknown,
  ancestors: Set<unknown>,
  verified: Set<unknown>,
  guards: ObjectShapeGuard[],
  collectionGuards: CollectionGuard[],
  snapshots: ShapeSnapshots,
  optionalSnapshots: OptionalSnapshots,
): boolean {
  if (schema === null || typeof schema !== 'object' || hasProxyInProtoChain(schema)) {
    return false;
  }
  if (ancestors.has(schema)) {
    return false;
  }
  if (verified.has(schema)) {
    return true;
  }

  const optMethod = getBoundSchemaMethod(schema, 'isOptional');
  if (!optMethod.ok) return false;
  const spMethod = getBoundSchemaMethod(schema, 'safeParse');
  if (!spMethod.ok) return false;

  const defDesc = Object.getOwnPropertyDescriptor(schema, '_def');
  if (!defDesc || defDesc.get !== undefined || defDesc.set !== undefined) {
    return false;
  }
  const def = defDesc.value as Record<string, unknown> | null | undefined;
  if (def === null || typeof def !== 'object' || hasProxyInProtoChain(def)) {
    return false;
  }
  const defProps = snapshotPlainRecord(def);
  if (defProps === null) {
    return false;
  }
  collectionGuards.push({
    kind: 'schemaDef',
    schema,
    def,
    proto: Object.getPrototypeOf(schema),
    isOptionalFn: optMethod.fn,
    safeParseFn: spMethod.fn,
  });
  collectionGuards.push({ kind: 'record', ref: def, expected: defProps });

  const typeName = def.typeName;
  if (typeof typeName !== 'string') {
    return false;
  }
  if (!snapshotDefConstraints(def, collectionGuards)) {
    return false;
  }
  if (STATIC_LEAF_TYPE_NAMES.has(typeName)) {
    if (typeName === 'ZodLiteral' && def.value !== null && typeof def.value === 'object') {
      return false;
    }
    verified.add(schema);
    return true;
  }

  ancestors.add(schema);
  try {
    let ok = false;
    switch (typeName) {
      case 'ZodEnum': {
        const expected = snapshotPlainArray(def.values);
        if (expected === null) return false;
        collectionGuards.push({ kind: 'array', ref: def.values as unknown[], expected });
        ok = true;
        break;
      }
      case 'ZodNativeEnum': {
        const expected = snapshotPlainRecord(def.values);
        if (expected === null) return false;
        collectionGuards.push({
          kind: 'record',
          ref: def.values as Record<string, unknown>,
          expected,
        });
        ok = true;
        break;
      }
      case 'ZodArray':
      case 'ZodBranded':
      case 'ZodPromise':
        ok = isCacheableZodSchema(
          def.type,
          ancestors,
          verified,
          guards,
          collectionGuards,
          snapshots,
          optionalSnapshots,
        );
        break;
      case 'ZodOptional':
      case 'ZodNullable':
      case 'ZodReadonly':
        ok = isCacheableZodSchema(
          def.innerType,
          ancestors,
          verified,
          guards,
          collectionGuards,
          snapshots,
          optionalSnapshots,
        );
        break;
      case 'ZodPipeline':
        ok =
          isCacheableZodSchema(
            def.in,
            ancestors,
            verified,
            guards,
            collectionGuards,
            snapshots,
            optionalSnapshots,
          ) &&
          isCacheableZodSchema(
            def.out,
            ancestors,
            verified,
            guards,
            collectionGuards,
            snapshots,
            optionalSnapshots,
          );
        break;
      case 'ZodIntersection':
        ok =
          isCacheableZodSchema(
            def.left,
            ancestors,
            verified,
            guards,
            collectionGuards,
            snapshots,
            optionalSnapshots,
          ) &&
          isCacheableZodSchema(
            def.right,
            ancestors,
            verified,
            guards,
            collectionGuards,
            snapshots,
            optionalSnapshots,
          );
        break;
      case 'ZodUnion':
      case 'ZodDiscriminatedUnion': {
        const expected = snapshotPlainArray(def.options);
        if (expected === null) return false;
        collectionGuards.push({ kind: 'array', ref: def.options as unknown[], expected });
        ok = true;
        for (const option of expected) {
          if (
            !isCacheableZodSchema(
              option,
              ancestors,
              verified,
              guards,
              collectionGuards,
              snapshots,
              optionalSnapshots,
            )
          ) {
            ok = false;
            break;
          }
        }
        break;
      }
      case 'ZodTuple': {
        const expected = snapshotPlainArray(def.items);
        if (expected === null) return false;
        collectionGuards.push({ kind: 'array', ref: def.items as unknown[], expected });
        ok = true;
        for (const item of expected) {
          if (
            !isCacheableZodSchema(
              item,
              ancestors,
              verified,
              guards,
              collectionGuards,
              snapshots,
              optionalSnapshots,
            )
          ) {
            ok = false;
            break;
          }
        }
        if (ok && def.rest != null) {
          ok = isCacheableZodSchema(
            def.rest,
            ancestors,
            verified,
            guards,
            collectionGuards,
            snapshots,
            optionalSnapshots,
          );
        }
        break;
      }
      case 'ZodRecord':
      case 'ZodMap':
        ok =
          isCacheableZodSchema(
            def.keyType,
            ancestors,
            verified,
            guards,
            collectionGuards,
            snapshots,
            optionalSnapshots,
          ) &&
          isCacheableZodSchema(
            def.valueType,
            ancestors,
            verified,
            guards,
            collectionGuards,
            snapshots,
            optionalSnapshots,
          );
        break;
      case 'ZodSet':
        ok = isCacheableZodSchema(
          def.valueType,
          ancestors,
          verified,
          guards,
          collectionGuards,
          snapshots,
          optionalSnapshots,
        );
        break;
      case 'ZodObject': {
        if (typeof def.shape !== 'function') return false;
        const objectDef = (schema as z.AnyZodObject)._def;
        const shape = readShape(objectDef, snapshots);
        if (shape === null || typeof shape !== 'object' || nodeTypes.isProxy(shape)) {
          return false;
        }
        const proto = Object.getPrototypeOf(shape);
        if (proto !== Object.prototype && proto !== null) {
          return false;
        }
        if (Object.getOwnPropertySymbols(shape).length > 0) {
          return false;
        }
        const keys = Object.keys(shape);
        const expectedFields: [string, z.ZodTypeAny][] = [];
        const expectedOptionals: boolean[] = [];
        for (let i = 0; i < keys.length; i++) {
          const key = keys[i];
          if (key === undefined) continue;
          const desc = Object.getOwnPropertyDescriptor(shape, key);
          if (!desc || desc.get !== undefined || desc.set !== undefined) {
            return false;
          }
          expectedFields.push([key, desc.value]);
        }
        // Pin the same field references for conversion and for the next cache lookup.
        snapshots.set(objectDef, Object.fromEntries(expectedFields));
        ok = true;
        for (const [, field] of expectedFields) {
          if (
            !isCacheableZodSchema(
              field,
              ancestors,
              verified,
              guards,
              collectionGuards,
              snapshots,
              optionalSnapshots,
            )
          ) {
            ok = false;
            break;
          }
          const opt = readOptional(field, optionalSnapshots);
          if (!opt.ok) {
            ok = false;
            break;
          }
          expectedOptionals.push(opt.optional);
        }
        if (ok) {
          guards.push({ def: objectDef, expectedFields, expectedOptionals });
        }
        if (ok && def.catchall != null) {
          ok = isCacheableZodSchema(
            def.catchall,
            ancestors,
            verified,
            guards,
            collectionGuards,
            snapshots,
            optionalSnapshots,
          );
        }
        break;
      }
      default:
        // Includes ZodDefault, ZodLazy, ZodEffects, ZodCatch, ZodFunction, and any custom/unknown types.
        ok = false;
    }
    if (ok) {
      verified.add(schema);
    }
    return ok;
  } finally {
    ancestors.delete(schema);
  }
}

function areShapeGuardsValid(
  guards: readonly ObjectShapeGuard[] | undefined,
  snapshots: ShapeSnapshots,
  optionalSnapshots: OptionalSnapshots,
): boolean {
  if (guards === undefined || guards.length === 0) return true;
  for (let i = 0; i < guards.length; i++) {
    const guard = guards[i];
    if (guard === undefined) continue;
    const shape = readShape(guard.def, snapshots);
    if (shape === null || typeof shape !== 'object' || nodeTypes.isProxy(shape)) return false;
    const proto = Object.getPrototypeOf(shape);
    if (proto !== Object.prototype && proto !== null) return false;
    if (Object.getOwnPropertySymbols(shape).length > 0) return false;
    const keys = Object.keys(shape);
    const expected = guard.expectedFields;
    if (keys.length !== expected.length) return false;
    for (let j = 0; j < expected.length; j++) {
      const pair = expected[j];
      if (pair === undefined) continue;
      const key = pair[0];
      if (keys[j] !== key) return false;
      const desc = Object.getOwnPropertyDescriptor(shape, key);
      if (
        !desc ||
        desc.get !== undefined ||
        desc.set !== undefined ||
        !Object.is(desc.value, pair[1])
      ) {
        return false;
      }
      const opt = readOptional(desc.value, optionalSnapshots);
      if (!opt.ok || opt.optional !== guard.expectedOptionals[j]) {
        return false;
      }
    }
  }
  return true;
}

function cloneJsonSchemaInternal(
  value: unknown,
  key: string,
  ancestors: Set<object>,
  allowToJson: boolean,
): unknown {
  if (typeof value === 'function') {
    // Functions returned by an outer `toJSON()` are omitted by `JSON.stringify` (never invoking
    // any `toJSON` property attached to the function itself).
    return allowToJson ? value : undefined;
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  const proto = Object.getPrototypeOf(value);
  if (
    allowToJson &&
    value instanceof Date &&
    proto === Date.prototype &&
    !Object.hasOwn(value, 'toJSON') &&
    !Object.hasOwn(value, 'toISOString') &&
    !Object.hasOwn(value, 'valueOf') &&
    !Object.hasOwn(value, Symbol.toPrimitive)
  ) {
    // Use intrinsic Date.prototype.getTime so overridden `date.getTime()` never alters the clone.
    return new Date(Date.prototype.getTime.call(value));
  }
  if (
    allowToJson &&
    value instanceof RegExp &&
    proto === RegExp.prototype &&
    !Object.hasOwn(value, 'toJSON') &&
    Object.keys(value).length === 0
  ) {
    return new RegExp(value.source, value.flags);
  }
  if (ancestors.has(value)) {
    return value;
  }
  if (allowToJson) {
    const toJSON = (value as { toJSON?: unknown }).toJSON;
    if (typeof toJSON === 'function') {
      const converted = (toJSON as (k: string) => unknown).call(value, key);
      if (converted === value) {
        return cloneJsonSchemaInternal(value, key, ancestors, false);
      }
      ancestors.add(value);
      try {
        return cloneJsonSchemaInternal(converted, key, ancestors, false);
      } finally {
        ancestors.delete(value);
      }
    }
  }
  // Match ECMA-262 SerializeJSONProperty for boxed primitives and their subclasses (including cross-realm).
  // Use intrinsic `nodeTypes` checks alone so Proxies wrapping boxed primitives are not falsely matched.
  if (nodeTypes.isStringObject(value)) {
    return String(value);
  }
  if (nodeTypes.isNumberObject(value)) {
    return Number(value);
  }
  if (nodeTypes.isBooleanObject(value)) {
    return Boolean.prototype.valueOf.call(value);
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const len = value.length;
      const copy = new Array<unknown>(len);
      for (let i = 0; i < len; i++) {
        const item = value[i];
        copy[i] =
          item !== null && typeof item === 'object'
            ? cloneJsonSchemaInternal(item, String(i), ancestors, true)
            : item;
      }
      return copy;
    }
    const src = value as Record<string, unknown>;
    const copy: Record<string, unknown> = {};
    for (const propKey in src) {
      if (Object.hasOwn(src, propKey)) {
        const val = src[propKey];
        // When cloning the object returned by an outer `toJSON()` (`allowToJson === false`),
        // omit any own enumerable `toJSON` function so subsequent `JSON.stringify` does not
        // invoke a second-level `toJSON()` hook (matching ECMA-262 SerializeJSONProperty).
        if (!allowToJson && propKey === 'toJSON' && typeof val === 'function') {
          continue;
        }
        const cloned =
          val !== null && typeof val === 'object'
            ? cloneJsonSchemaInternal(val, propKey, ancestors, true)
            : val;
        if (propKey === '__proto__') {
          Object.defineProperty(copy, propKey, {
            value: cloned,
            writable: true,
            enumerable: true,
            configurable: true,
          });
        } else {
          copy[propKey] = cloned;
        }
      }
    }
    return copy;
  } finally {
    ancestors.delete(value);
  }
}

/**
 * Deep clone JSON Schema values so callers cannot mutate cached entries, while preserving
 * `Date` instances, `RegExp` values, and objects (including plain objects with non-enumerable
 * `toJSON(key)`) so direct conversion and generated OpenAPI schemas serialize identically.
 */
export function cloneJsonSchema<T>(value: T): T {
  return cloneJsonSchemaInternal(value, '', new Set(), true) as T;
}

const BUILTIN_ZOD_PROTOS = new Map<string, object>([
  ['ZodOptional', z.ZodOptional.prototype],
  ['ZodNullable', z.ZodNullable.prototype],
  ['ZodReadonly', z.ZodReadonly.prototype],
  ['ZodDefault', z.ZodDefault.prototype],
  ['ZodCatch', z.ZodCatch.prototype],
  ['ZodBranded', z.ZodBranded.prototype],
  ['ZodEffects', z.ZodEffects.prototype],
  ['ZodUnion', z.ZodUnion.prototype],
  ['ZodDiscriminatedUnion', z.ZodDiscriminatedUnion.prototype],
  ['ZodIntersection', z.ZodIntersection.prototype],
  ['ZodPipeline', z.ZodPipeline.prototype],
  ['ZodLazy', z.ZodLazy.prototype],
]);

function buildOpenApiEntry(
  schema: z.ZodTypeAny,
  snapshots: ShapeSnapshots,
  optionalSnapshots: OptionalSnapshots,
): CachedOpenApiSchemaEntry {
  // Redirect captured and lazily encountered object/lazy definitions so each dynamic
  // `z.late.object()`, accessor-backed shape property, or `z.lazy()` getter (including
  // under wrappers such as `.nullable()`, `.readonly()`, `.brand()`, `.refine()`, unions,
  // and nested `z.lazy()`) is invoked at most once per conversion, without mutating
  // application-owned Zod definitions or dropping inherited enumerable shape fields.
  const pinned = new Map<z.ZodTypeDef, z.ZodTypeDef>();
  const pinnedCopies = new Set<z.ZodTypeDef>();
  const pinnedSchemas = new Map<z.ZodTypeAny, z.ZodTypeAny>();
  const registerPinned = (orig: z.ZodTypeDef, copy: z.ZodTypeDef): z.ZodTypeDef => {
    pinned.set(orig, copy);
    pinnedCopies.add(copy);
    return copy;
  };
  const getOrPinLazyDef = (lazyDef: z.ZodLazyDef): z.ZodLazyDef => {
    const existing = pinned.get(lazyDef);
    if (existing) return existing as z.ZodLazyDef;
    let resolved: z.ZodTypeAny | undefined;
    let hasResolved = false;
    return registerPinned(lazyDef, {
      ...lazyDef,
      getter: () => {
        if (!hasResolved) {
          resolved = pinSchema(lazyDef.getter());
          hasResolved = true;
        }
        return resolved as z.ZodTypeAny;
      },
    } as z.ZodTypeDef) as z.ZodLazyDef;
  };
  const NON_CHILD_INSPECTING_TYPES = new Set([
    'ZodObject',
    'ZodArray',
    'ZodRecord',
    'ZodTuple',
    'ZodSet',
    'ZodMap',
    'ZodPromise',
  ]);
  const DELEGATING_METHOD_KEYS = new Set(['isOptional', 'isNullable', 'safeParse', 'parse']);
  const getProtoMethodSafe = (
    proto: object | null,
    key: string,
  ): ((...args: unknown[]) => unknown) | undefined => {
    let cur = proto;
    while (cur !== null) {
      if (nodeTypes.isProxy(cur)) return undefined;
      const desc = Object.getOwnPropertyDescriptor(cur, key);
      if (desc !== undefined) {
        if (desc.get !== undefined || desc.set !== undefined) return undefined;
        if (typeof desc.value === 'function' && !hasProxyInProtoChain(desc.value as object)) {
          return desc.value as (...args: unknown[]) => unknown;
        }
        return undefined;
      }
      cur = Object.getPrototypeOf(cur);
    }
    return undefined;
  };
  const needsRebindMemo = new Map<unknown, boolean>();
  const needsRebindVisiting = new Set<unknown>();
  const subtreeNeedsRebind = (candidate: unknown): boolean => {
    if (!candidate || typeof candidate !== 'object' || !('_def' in candidate)) return false;
    const memo = needsRebindMemo.get(candidate);
    if (memo !== undefined) return memo;
    if (needsRebindVisiting.has(candidate)) return true;
    const def = (candidate as { _def?: Record<string, unknown> })._def;
    if (!def || typeof def !== 'object') {
      needsRebindMemo.set(candidate, false);
      return false;
    }
    const tn = def.typeName;
    if (tn === 'ZodLazy') {
      needsRebindMemo.set(candidate, true);
      return true;
    }
    needsRebindVisiting.add(candidate);
    let res = false;
    try {
      if (tn === 'ZodEffects') {
        const effType = (def.effect as { type?: unknown } | undefined)?.type;
        res =
          effType === 'preprocess' ? subtreeNeedsPin(def.schema) : subtreeNeedsRebind(def.schema);
      } else if (tn === 'ZodPipeline') {
        res = subtreeNeedsPin(def.in) || subtreeNeedsPin(def.out);
      } else if (tn === 'ZodDefault' || tn === 'ZodCatch') {
        res = subtreeNeedsPin(def.innerType);
      } else if (tn === 'ZodOptional' || tn === 'ZodNullable' || tn === 'ZodReadonly') {
        res = subtreeNeedsRebind(def.innerType);
      } else if (tn === 'ZodBranded' || tn === 'ZodArray' || tn === 'ZodPromise') {
        res = subtreeNeedsRebind(def.type);
      } else if (tn === 'ZodSet') {
        res = subtreeNeedsRebind(def.valueType);
      } else if (tn === 'ZodRecord' || tn === 'ZodMap') {
        res = subtreeNeedsRebind(def.keyType) || subtreeNeedsRebind(def.valueType);
      } else if (tn === 'ZodTuple') {
        res =
          (Array.isArray(def.items) && def.items.some((it) => subtreeNeedsRebind(it))) ||
          subtreeNeedsRebind(def.rest);
      } else if (tn === 'ZodUnion' || tn === 'ZodDiscriminatedUnion') {
        res = Array.isArray(def.options) && def.options.some((opt) => subtreeNeedsRebind(opt));
      } else if (tn === 'ZodIntersection') {
        res = subtreeNeedsRebind(def.left) || subtreeNeedsRebind(def.right);
      }
    } finally {
      needsRebindVisiting.delete(candidate);
    }
    needsRebindMemo.set(candidate, res);
    return res;
  };
  const rebuildZod = (orig: z.ZodTypeAny, nextDef: z.ZodTypeDef): z.ZodTypeAny => {
    const origTypeName = (orig._def as { typeName?: unknown } | undefined)?.typeName;
    const proto = Object.getPrototypeOf(orig) as object | null;
    const isExactBuiltin =
      typeof origTypeName === 'string' && BUILTIN_ZOD_PROTOS.get(origTypeName) === proto;
    const isDelegatingWrapper =
      isExactBuiltin && !NON_CHILD_INSPECTING_TYPES.has(origTypeName) && subtreeNeedsRebind(orig);
    // Clone via prototype + own property descriptors for EVERY Zod schema type (including
    // wrapper subclasses with custom constructors or `#private` fields) so custom subclass
    // state, plain/bound/Proxy `isOptional` and `safeParse` overrides, and frozen wrappers
    // are preserved. Reset `ZodObject._cached` so pre-parsed objects read the pinned shape.
    const cloned = Object.create(proto) as Record<string, unknown>;
    const canHookOrigParse =
      isDelegatingWrapper && Object.isExtensible(orig) && !Object.hasOwn(orig, '_parse');
    const ownKeys = Reflect.ownKeys(orig);
    for (let i = 0; i < ownKeys.length; i++) {
      const key = ownKeys[i];
      if (
        key === undefined ||
        key === '_def' ||
        (origTypeName === 'ZodObject' && key === '_cached')
      ) {
        continue;
      }
      const desc = Object.getOwnPropertyDescriptor(orig, key);
      if (!desc) continue;
      if (
        isDelegatingWrapper &&
        !canHookOrigParse &&
        typeof key === 'string' &&
        DELEGATING_METHOD_KEYS.has(key) &&
        desc.get === undefined &&
        desc.set === undefined &&
        typeof desc.value === 'function' &&
        !hasProxyInProtoChain(desc.value as object)
      ) {
        // Frozen built-in wrapper fallback: rebind Zod's default prototype methods.
        const nameDesc = Object.getOwnPropertyDescriptor(desc.value, 'name');
        if (
          nameDesc &&
          nameDesc.get === undefined &&
          nameDesc.set === undefined &&
          nameDesc.value === `bound ${key}`
        ) {
          const protoFn = getProtoMethodSafe(proto, key);
          if (protoFn) {
            Object.defineProperty(cloned, key, {
              ...desc,
              value: protoFn.bind(cloned),
            });
            continue;
          }
        }
      }
      Object.defineProperty(cloned, key, desc);
    }
    Object.defineProperty(cloned, '_def', {
      configurable: true,
      enumerable: true,
      writable: true,
      value: nextDef,
    });
    if (origTypeName === 'ZodObject') {
      Object.defineProperty(cloned, '_cached', {
        configurable: true,
        enumerable: true,
        writable: true,
        value: null,
      });
    }
    if (canHookOrigParse) {
      // For non-frozen built-in delegating wrappers, route `orig._parse` to `cloned._parse`
      // ONLY during `isOptional()` so:
      //  - Zod's default `isOptional()` delegates through `cloned._parse` (pinned `_def`)
      //  - Any user-bound `isOptional` or `safeParse` override on `orig` runs verbatim!
      const protoParse = getProtoMethodSafe(proto, '_parse');
      if (protoParse) {
        const boundClonedParse = protoParse.bind(cloned);
        Object.defineProperty(cloned, 'isOptional', {
          configurable: true,
          enumerable: true,
          writable: true,
          value: () => {
            Object.defineProperty(orig, '_parse', {
              configurable: true,
              writable: true,
              enumerable: false,
              value: boundClonedParse,
            });
            try {
              return orig.isOptional();
            } finally {
              delete (orig as unknown as Record<string, unknown>)._parse;
            }
          },
        });
      }
    }
    return cloned as unknown as z.ZodTypeAny;
  };
  // Track whether a schema subtree contains any `ZodObject` or `ZodLazy` that actually
  // requires pinning so ordinary container fields (arrays, records, unions, tuples,
  // nullable, optional, effects, branded, subclasses) are returned untouched.
  const needsPinMemo = new Map<unknown, boolean>();
  const needsPinVisiting = new Set<unknown>();
  const subtreeNeedsPin = (candidate: unknown): boolean => {
    if (!candidate || typeof candidate !== 'object' || !('_def' in candidate)) return false;
    const memo = needsPinMemo.get(candidate);
    if (memo !== undefined) return memo;
    if (needsPinVisiting.has(candidate)) return true;
    const def = (candidate as { _def?: Record<string, unknown> })._def;
    if (!def || typeof def !== 'object') {
      needsPinMemo.set(candidate, false);
      return false;
    }
    const tn = def.typeName;
    if (tn === 'ZodLazy' || tn === 'ZodObject') {
      needsPinMemo.set(candidate, true);
      return true;
    }
    needsPinVisiting.add(candidate);
    let res = false;
    try {
      if (
        tn === 'ZodOptional' ||
        tn === 'ZodNullable' ||
        tn === 'ZodReadonly' ||
        tn === 'ZodDefault' ||
        tn === 'ZodCatch'
      ) {
        res = subtreeNeedsPin(def.innerType);
      } else if (tn === 'ZodBranded' || tn === 'ZodArray' || tn === 'ZodPromise') {
        res = subtreeNeedsPin(def.type);
      } else if (tn === 'ZodSet') {
        res = subtreeNeedsPin(def.valueType);
      } else if (tn === 'ZodRecord' || tn === 'ZodMap') {
        res = subtreeNeedsPin(def.keyType) || subtreeNeedsPin(def.valueType);
      } else if (tn === 'ZodTuple') {
        res =
          (Array.isArray(def.items) && def.items.some((it) => subtreeNeedsPin(it))) ||
          subtreeNeedsPin(def.rest);
      } else if (tn === 'ZodEffects') {
        res = subtreeNeedsPin(def.schema);
      } else if (tn === 'ZodUnion' || tn === 'ZodDiscriminatedUnion') {
        res = Array.isArray(def.options) && def.options.some((opt) => subtreeNeedsPin(opt));
      } else if (tn === 'ZodIntersection') {
        res = subtreeNeedsPin(def.left) || subtreeNeedsPin(def.right);
      } else if (tn === 'ZodPipeline') {
        res = subtreeNeedsPin(def.in) || subtreeNeedsPin(def.out);
      }
    } finally {
      needsPinVisiting.delete(candidate);
    }
    needsPinMemo.set(candidate, res);
    return res;
  };
  const pinSchema = (candidate: z.ZodTypeAny): z.ZodTypeAny => {
    if (!candidate || typeof candidate !== 'object' || !('_def' in candidate)) {
      return candidate;
    }
    const cached = pinnedSchemas.get(candidate);
    if (cached !== undefined) return cached;
    if (!subtreeNeedsPin(candidate)) {
      pinnedSchemas.set(candidate, candidate);
      return candidate;
    }
    const def = candidate._def as Record<string, unknown> | undefined;
    if (!def || typeof def !== 'object') {
      pinnedSchemas.set(candidate, candidate);
      return candidate;
    }
    const typeName = def.typeName;
    if (typeName === 'ZodLazy' && typeof (def as unknown as z.ZodLazyDef).getter === 'function') {
      const lazyCopy = getOrPinLazyDef(def as unknown as z.ZodLazyDef);
      const rebuilt = rebuildZod(candidate, lazyCopy);
      pinnedSchemas.set(candidate, rebuilt);
      return rebuilt;
    }
    if (
      typeName === 'ZodObject' &&
      typeof (def as unknown as z.ZodObjectDef).shape === 'function'
    ) {
      const objDef = def as unknown as z.ZodObjectDef;
      const existingDef = pinned.get(objDef);
      if (existingDef) {
        const rebuilt = rebuildZod(candidate, existingDef);
        pinnedSchemas.set(candidate, rebuilt);
        return rebuilt;
      }
      let shape: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      const copyDef = registerPinned(objDef, {
        ...objDef,
        shape: () => shape,
      } as z.ZodTypeDef);
      const rebuilt = rebuildZod(candidate, copyDef);
      // Register before recursing into shape/catchall so recursive `z.late.object()`
      // schemas reuse the exact same `copyDef` and `rebuilt` on back-edges.
      pinnedSchemas.set(candidate, rebuilt);
      shape = pinShape(readShape(objDef, snapshots));
      if (objDef.catchall && typeof objDef.catchall === 'object' && '_def' in objDef.catchall) {
        const pinnedCatchall = pinSchema(objDef.catchall as z.ZodTypeAny);
        if (pinnedCatchall !== objDef.catchall) {
          (copyDef as unknown as { catchall: z.ZodTypeAny }).catchall = pinnedCatchall;
        }
      }
      return rebuilt;
    }
    // For all wrapper/container schemas, allocate and register the rebuilt wrapper
    // BEFORE recursing into children so recursive back-edges (such as
    // `const family = z.record(node); const node = z.late.object(() => ({ children: family }))`)
    // resolve to the exact same wrapper `_def` identity as the root.
    const registerContainer = (): { copyDef: Record<string, unknown>; rebuilt: z.ZodTypeAny } => {
      const copyDef: Record<string, unknown> = { ...def };
      const rebuilt = rebuildZod(candidate, copyDef as unknown as z.ZodTypeDef);
      pinnedSchemas.set(candidate, rebuilt);
      return { copyDef, rebuilt };
    };
    if (
      (typeName === 'ZodOptional' ||
        typeName === 'ZodNullable' ||
        typeName === 'ZodReadonly' ||
        typeName === 'ZodDefault' ||
        typeName === 'ZodCatch') &&
      def.innerType
    ) {
      const { copyDef, rebuilt } = registerContainer();
      copyDef.innerType = pinSchema(def.innerType as z.ZodTypeAny);
      return rebuilt;
    }
    if (
      (typeName === 'ZodBranded' || typeName === 'ZodArray' || typeName === 'ZodPromise') &&
      def.type
    ) {
      const { copyDef, rebuilt } = registerContainer();
      copyDef.type = pinSchema(def.type as z.ZodTypeAny);
      return rebuilt;
    }
    if (typeName === 'ZodSet' && def.valueType) {
      const { copyDef, rebuilt } = registerContainer();
      copyDef.valueType = pinSchema(def.valueType as z.ZodTypeAny);
      return rebuilt;
    }
    if ((typeName === 'ZodRecord' || typeName === 'ZodMap') && def.valueType) {
      const { copyDef, rebuilt } = registerContainer();
      if (def.keyType) copyDef.keyType = pinSchema(def.keyType as z.ZodTypeAny);
      copyDef.valueType = pinSchema(def.valueType as z.ZodTypeAny);
      return rebuilt;
    }
    if (typeName === 'ZodTuple' && Array.isArray(def.items)) {
      const { copyDef, rebuilt } = registerContainer();
      copyDef.items = (def.items as z.ZodTypeAny[]).map((item) => pinSchema(item));
      if (def.rest) copyDef.rest = pinSchema(def.rest as z.ZodTypeAny);
      return rebuilt;
    }
    if (typeName === 'ZodEffects' && def.schema) {
      const { copyDef, rebuilt } = registerContainer();
      copyDef.schema = pinSchema(def.schema as z.ZodTypeAny);
      return rebuilt;
    }
    if (typeName === 'ZodUnion' && Array.isArray(def.options)) {
      const { copyDef, rebuilt } = registerContainer();
      copyDef.options = (def.options as z.ZodTypeAny[]).map((opt) => pinSchema(opt));
      return rebuilt;
    }
    if (typeName === 'ZodDiscriminatedUnion' && Array.isArray(def.options)) {
      const { copyDef, rebuilt } = registerContainer();
      copyDef.options = (def.options as z.ZodTypeAny[]).map((opt) => pinSchema(opt));
      if (def.optionsMap instanceof Map) {
        copyDef.optionsMap = new Map(
          [...(def.optionsMap as Map<unknown, z.ZodTypeAny>).entries()].map(([k, v]) => [
            k,
            pinSchema(v),
          ]),
        );
      }
      return rebuilt;
    }
    if (typeName === 'ZodIntersection' && def.left && def.right) {
      const { copyDef, rebuilt } = registerContainer();
      copyDef.left = pinSchema(def.left as z.ZodTypeAny);
      copyDef.right = pinSchema(def.right as z.ZodTypeAny);
      return rebuilt;
    }
    if (typeName === 'ZodPipeline' && def.in && def.out) {
      const { copyDef, rebuilt } = registerContainer();
      copyDef.in = pinSchema(def.in as z.ZodTypeAny);
      copyDef.out = pinSchema(def.out as z.ZodTypeAny);
      return rebuilt;
    }
    pinnedSchemas.set(candidate, candidate);
    return candidate;
  };
  const pinShape = (shape: Record<string, unknown>): Record<string, unknown> => {
    // Materialize own and inherited enumerable properties once into a plain object so
    // accessor-backed shape properties are never read twice and inherited fields are kept.
    const materialized: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const key in shape) {
      const value = shape[key];
      let pinnedValue =
        value && typeof value === 'object' && '_def' in value
          ? pinSchema(value as z.ZodTypeAny)
          : value;
      // Memoize `isOptional()` per original field identity across the entire conversion
      // (including fields skipped when cacheability inspection exited early on a sibling)
      // so dynamic/throwing `isOptional()` implementations run at most once per conversion.
      if (value && typeof value === 'object' && pinnedValue && typeof pinnedValue === 'object') {
        const basePinned = pinnedValue as z.ZodTypeAny;
        pinnedValue = Object.create(basePinned, {
          isOptional: {
            configurable: true,
            writable: true,
            value: () => {
              const existing = optionalSnapshots.get(value);
              if (existing !== undefined) {
                if (existing.ok) return existing.optional;
                throw existing.error;
              }
              try {
                const optional = Boolean(basePinned.isOptional());
                optionalSnapshots.set(value, { ok: true, optional });
                return optional;
              } catch (error) {
                optionalSnapshots.set(value, { ok: false, error });
                throw error;
              }
            },
          },
        });
      }
      Object.defineProperty(materialized, key, {
        value: pinnedValue,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    return materialized;
  };
  const pinnedRoot = pinSchema(schema);
  for (const [def, shape] of snapshots) {
    if (pinned.has(def)) continue;
    let pinnedShape: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    const copyDef = registerPinned(def, { ...def, shape: () => pinnedShape } as z.ZodTypeDef);
    pinnedShape = pinShape(shape);
    const objDef = def as z.ZodObjectDef;
    if (objDef.catchall && typeof objDef.catchall === 'object' && '_def' in objDef.catchall) {
      const pinnedCatchall = pinSchema(objDef.catchall as z.ZodTypeAny);
      if (pinnedCatchall !== objDef.catchall) {
        (copyDef as unknown as { catchall: z.ZodTypeAny }).catchall = pinnedCatchall;
      }
    }
  }
  const json = zodToJsonSchema(pinnedRoot, {
    $refStrategy: 'none',
    target: 'openApi3',
    override: (def, refs, _seen, forceResolution) => {
      if (pinnedCopies.has(def)) return ignoreOverride;
      const existing = pinned.get(def);
      if (existing) return parseDef(existing, refs, forceResolution);
      if (def && typeof def === 'object') {
        const typeName = (def as { typeName?: unknown }).typeName;
        if (typeName === 'ZodObject' && typeof (def as z.ZodObjectDef).shape === 'function') {
          const objDef = def as z.ZodObjectDef;
          let shape: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
          const copy = registerPinned(def, { ...objDef, shape: () => shape } as z.ZodTypeDef);
          shape = pinShape(readShape(objDef, snapshots));
          if (objDef.catchall && typeof objDef.catchall === 'object' && '_def' in objDef.catchall) {
            const pinnedCatchall = pinSchema(objDef.catchall as z.ZodTypeAny);
            if (pinnedCatchall !== objDef.catchall) {
              (copy as unknown as { catchall: z.ZodTypeAny }).catchall = pinnedCatchall;
            }
          }
          return parseDef(copy, refs, forceResolution);
        }
        if (typeName === 'ZodLazy' && typeof (def as z.ZodLazyDef).getter === 'function') {
          const copy = getOrPinLazyDef(def as z.ZodLazyDef);
          return parseDef(copy, refs, forceResolution);
        }
      }
      return ignoreOverride;
    },
  }) as Record<string, unknown>;
  const isObject =
    json.type === 'object' && typeof json.properties === 'object' && json.properties !== null;
  return isObject
    ? {
        schema: json,
        properties: json.properties as Record<string, Record<string, unknown>>,
        requiredSet: Array.isArray(json.required) ? new Set(json.required as string[]) : undefined,
      }
    : { schema: json };
}

function resolveOpenApiEntry(schema: z.ZodTypeAny): {
  entry: CachedOpenApiSchemaEntry;
  cached: boolean;
} {
  const snapshots: ShapeSnapshots = new Map();
  const optionalSnapshots: OptionalSnapshots = new Map();
  const existing = openApiSchemaCache.get(schema);
  if (existing !== undefined) {
    const hasShapeGuards = existing.shapeGuards !== undefined && existing.shapeGuards.length > 0;
    if (
      areCollectionGuardsValid(existing.collectionGuards) &&
      (!hasShapeGuards ||
        (areShapeGuardsValid(existing.shapeGuards, snapshots, optionalSnapshots) &&
          areCollectionGuardsValid(existing.collectionGuards)))
    ) {
      return { entry: existing, cached: true };
    }
    openApiSchemaCache.delete(schema);
  }
  const guards: ObjectShapeGuard[] = [];
  const collectionGuards: CollectionGuard[] = [];
  const cacheable = isCacheableZodSchema(
    schema,
    new Set(),
    new Set(),
    guards,
    collectionGuards,
    snapshots,
    optionalSnapshots,
  );
  const entry = buildOpenApiEntry(schema, snapshots, optionalSnapshots);
  if (cacheable && areCollectionGuardsValid(collectionGuards)) {
    if (guards.length > 0) {
      entry.shapeGuards = guards;
    }
    if (collectionGuards.length > 0) {
      entry.collectionGuards = collectionGuards;
    }
    openApiSchemaCache.set(schema, entry);
    return { entry, cached: true };
  }
  return { entry, cached: false };
}

/**
 * @internal Return the cached OpenAPI JSON Schema entry directly for read-only inspection
 * within `@plumbus/api`. Dynamic schemas bypass the cache and convert fresh on every call.
 * Callers that embed parts of an entry into returned documents must clone those parts via
 * {@link cloneJsonSchema}.
 */
export function getCachedOpenApiEntry(schema: z.ZodTypeAny): CachedOpenApiSchemaEntry {
  return resolveOpenApiEntry(schema).entry;
}

/** @internal Read-only access to the cached OpenAPI JSON Schema object. */
export function getCachedOpenApiSchema(schema: z.ZodTypeAny): Record<string, unknown> {
  return getCachedOpenApiEntry(schema).schema;
}

/**
 * Convert a Zod schema to OpenAPI-compatible JSON Schema.
 * Uses unconstrained zod-to-json-schema (not Anthropic provider limits).
 * Zod object schemas strip unknown keys at runtime by default; we do not
 * force additionalProperties:false beyond what zod-to-json-schema emits.
 *
 * Static schemas are cached per Zod schema instance in a WeakMap (with live shape guards
 * catching `z.late.object()` or mutated object shapes and live collection guards catching
 * mutated `ZodEnum`, `ZodNativeEnum`, `ZodUnion`, `ZodDiscriminatedUnion`, and `ZodTuple`
 * backing values) and deep-cloned on return so caller mutations never corrupt the cache.
 * Dynamic schemas (`ZodDefault`, `ZodLazy`, `ZodEffects`, `ZodCatch`, and accessor-backed
 * or non-plain-prototype `ZodObject` shapes) bypass the cache and convert fresh on every call.
 */
export function zodToOpenApiSchema(schema: z.ZodTypeAny): Record<string, unknown> {
  const { entry, cached } = resolveOpenApiEntry(schema);
  return cached ? cloneJsonSchema(entry.schema) : entry.schema;
}
