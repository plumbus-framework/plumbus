import { types as nodeTypes } from 'node:util';
import { z } from 'zod';
import {
  ignoreOverride,
  type JsonSchema7Type,
  parseObjectDef,
  type Seen,
  zodToJsonSchema,
} from 'zod-to-json-schema';
import { cloneJsonValue } from '../schema/static-schema-cache.js';

const allowedStringFormats = new Set([
  'date-time',
  'time',
  'date',
  'duration',
  'email',
  'hostname',
  'uri',
  'ipv4',
  'ipv6',
  'uuid',
]);

export interface ProviderJsonSchemaResult {
  schema: Record<string, unknown>;
  optionalParameterCount: number;
  unionParameterCount: number;
}

export interface ProviderJsonSchemaOptions {
  promptName?: string;
  /**
   * Keep limits (`minimum`, `maxLength`, `maxItems`, …) as JSON Schema keywords. By default
   * they move into the description, because providers refuse them in structured output.
   */
  keepConstraints?: boolean;
}

export class ProviderJsonSchemaError extends Error {
  readonly promptName?: string;

  constructor(message: string, promptName?: string) {
    super(promptName ? `${promptName}: ${message}` : message);
    this.name = 'ProviderJsonSchemaError';
    this.promptName = promptName;
  }
}

interface NormalizationState {
  promptName?: string;
  keepConstraints: boolean;
  optionalParameterCount: number;
  unionParameterCount: number;
  hasDefault: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fail(message: string, state: NormalizationState): never {
  throw new ProviderJsonSchemaError(message, state.promptName);
}

function appendDescription(schema: Record<string, unknown>, message: string): void {
  const existing = typeof schema.description === 'string' ? schema.description.trim() : '';
  schema.description = existing ? `${existing} ${message}` : message;
}

function stripConstraint(
  schema: Record<string, unknown>,
  key: string,
  describe: (value: unknown) => string,
): void {
  if (!(key in schema)) return;
  appendDescription(schema, describe(schema[key]));
  delete schema[key];
}

/** Move number and string limits into the description. */
function stripScalarLimits(schema: Record<string, unknown>): void {
  stripConstraint(schema, 'minimum', (constraint) => `Must be at least ${constraint}.`);
  stripConstraint(schema, 'maximum', (constraint) => `Must be at most ${constraint}.`);
  stripConstraint(
    schema,
    'exclusiveMinimum',
    (constraint) => `Must be greater than ${constraint}.`,
  );
  stripConstraint(schema, 'exclusiveMaximum', (constraint) => `Must be less than ${constraint}.`);
  stripConstraint(schema, 'multipleOf', (constraint) => `Must be a multiple of ${constraint}.`);
  stripConstraint(
    schema,
    'minLength',
    (constraint) => `Must be at least ${constraint} characters.`,
  );
  stripConstraint(schema, 'maxLength', (constraint) => `Must be at most ${constraint} characters.`);
}

function isPrimitiveEnumValue(value: unknown): boolean {
  return (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  );
}

function hasUnsupportedRegex(pattern: string): boolean {
  return (
    /\\[1-9]/.test(pattern) ||
    /\(\?[:=!<]/.test(pattern) ||
    /\\[bB]/.test(pattern) ||
    /\{\d{4,}(?:,\d*)?\}/.test(pattern) ||
    /\{\d+,\d{4,}\}/.test(pattern)
  );
}

function normalizeArray(value: unknown[], path: string, state: NormalizationState): unknown[] {
  return value.map((item, index) => normalizeSchemaNode(item, `${path}[${index}]`, state));
}

function cloneDefaultValue(value: unknown, seen = new Map<object, unknown>()): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return seen.get(value);
  if (value instanceof Date) return new Date(value.getTime());
  if (value instanceof RegExp) return new RegExp(value.source, value.flags);
  if (Array.isArray(value)) {
    const out = new Array<unknown>(value.length);
    seen.set(value, out);
    try {
      for (let i = 0; i < value.length; i += 1) {
        out[i] = cloneDefaultValue(value[i], seen);
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }
  const out: Record<string, unknown> = {};
  seen.set(value, out);
  try {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const cloned = cloneDefaultValue(v, seen);
      if (k === '__proto__') {
        Object.defineProperty(out, k, {
          value: cloned,
          writable: true,
          enumerable: true,
          configurable: true,
        });
      } else {
        out[k] = cloned;
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function normalizeSchemaNode(value: unknown, path: string, state: NormalizationState): unknown {
  if (typeof value === 'boolean') {
    fail(`boolean JSON Schema nodes are not supported at ${path}`, state);
  }
  if (Array.isArray(value)) {
    return normalizeArray(value, path, state);
  }
  if (!isRecord(value)) {
    return value;
  }

  const schema: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (key === '$schema') continue;
    schema[key] = child;
  }

  if ('default' in schema) {
    state.hasDefault = true;
  }

  if (Array.isArray(schema.enum)) {
    if (schema.enum.length === 0) fail(`empty enum is not supported at ${path}`, state);
    if (!schema.enum.every(isPrimitiveEnumValue)) {
      fail(`enum values must be primitive at ${path}`, state);
    }
  }

  if (Array.isArray(schema.anyOf)) {
    if (schema.anyOf.length === 0) fail(`empty anyOf is not supported at ${path}`, state);
    state.unionParameterCount += 1;
    schema.anyOf = normalizeArray(schema.anyOf, `${path}.anyOf`, state);
  }

  if (Array.isArray(schema.oneOf)) {
    if (schema.oneOf.length === 0) fail(`empty oneOf is not supported at ${path}`, state);
    state.unionParameterCount += 1;
    schema.anyOf = normalizeArray(schema.oneOf, `${path}.oneOf`, state);
    delete schema.oneOf;
  }

  if (Array.isArray(schema.allOf)) {
    for (const child of schema.allOf) {
      if (isRecord(child) && '$ref' in child) {
        fail(`allOf with $ref is not supported at ${path}`, state);
      }
    }
    schema.allOf = normalizeArray(schema.allOf, `${path}.allOf`, state);
  }

  if (Array.isArray(schema.type)) {
    state.unionParameterCount += 1;
  }

  if (schema.type === 'object' || isRecord(schema.properties)) {
    schema.type = 'object';
    if ('additionalProperties' in schema && schema.additionalProperties !== false) {
      fail(`additionalProperties must be false at ${path}`, state);
    }
    schema.additionalProperties = false;

    const properties = isRecord(schema.properties) ? schema.properties : {};
    const required = Array.isArray(schema.required)
      ? new Set(schema.required.filter((key): key is string => typeof key === 'string'))
      : new Set<string>();

    const normalizedProperties: Record<string, unknown> = {};
    for (const [propertyName, propertySchema] of Object.entries(properties)) {
      if (!required.has(propertyName)) {
        state.optionalParameterCount += 1;
      }
      normalizedProperties[propertyName] = normalizeSchemaNode(
        propertySchema,
        `${path}.properties.${propertyName}`,
        state,
      );
    }
    schema.properties = normalizedProperties;
    if (required.size > 0) {
      schema.required = [...required];
    } else {
      delete schema.required;
    }
  }

  if (schema.type === 'array' || 'items' in schema || 'prefixItems' in schema) {
    if (Array.isArray(schema.items)) {
      schema.prefixItems = normalizeArray(schema.items, `${path}.items`, state);
      delete schema.items;
    } else if ('items' in schema) {
      schema.items = normalizeSchemaNode(schema.items, `${path}.items`, state);
    }
    if (Array.isArray(schema.prefixItems)) {
      schema.prefixItems = normalizeArray(schema.prefixItems, `${path}.prefixItems`, state);
    }

    if (!state.keepConstraints) {
      if (typeof schema.minItems === 'number' && schema.minItems > 1) {
        appendDescription(schema, `Must contain at least ${schema.minItems} items.`);
        schema.minItems = 1;
      }
      stripConstraint(
        schema,
        'maxItems',
        (constraint) => `Must contain at most ${constraint} items.`,
      );
      delete schema.minContains;
      delete schema.maxContains;
    }
  }

  if (typeof schema.format === 'string' && !allowedStringFormats.has(schema.format)) {
    appendDescription(schema, `Expected string format: ${schema.format}.`);
    delete schema.format;
  }

  if (typeof schema.pattern === 'string' && hasUnsupportedRegex(schema.pattern)) {
    appendDescription(schema, `Must match pattern: ${schema.pattern}.`);
    delete schema.pattern;
  }

  if (!state.keepConstraints) stripScalarLimits(schema);

  for (const [key, child] of Object.entries(schema)) {
    if (
      key === 'properties' ||
      key === 'items' ||
      key === 'prefixItems' ||
      key === 'anyOf' ||
      key === 'allOf'
    ) {
      continue;
    }
    if (key === 'default') {
      schema.default = cloneDefaultValue(child);
      continue;
    }
    if (isRecord(child) || Array.isArray(child)) {
      schema[key] = normalizeSchemaNode(child, `${path}.${key}`, state);
    }
  }

  return schema;
}

/**
 * Exact function sources generated by Zod's own static `z.object()` constructors and
 * eager combinators (`.partial()`, `.required()`, `.pick()`, `.omit()`, `.strict()`,
 * `.passthrough()`, `.describe()`, `.catchall()`). `.extend()` and `.merge()` wrap
 * `this._def.shape()` dynamically and therefore bypass caching, alongside any custom
 * `z.late.object(fn)` getter, so evaluation order and invocation counts match
 * `zodToJsonSchema` verbatim.
 */
const STATIC_ZOD_OBJECT_SHAPE_SOURCES = new Set<string>([
  Function.prototype.toString.call(z.object({})._def.shape),
  Function.prototype.toString.call(z.object({}).partial()._def.shape),
]);

const UNCACHEABLE_TYPE_NAMES = new Set<string>([
  'ZodDefault',
  'ZodCatch',
  'ZodLazy',
  'ZodEffects',
  'ZodFunction',
]);

interface ObjectShapeGuard {
  def: Record<string, unknown>;
  shapeFn: () => unknown;
  rawShape: Record<string, unknown>;
  expectedFields: ReadonlyArray<readonly [string, unknown]>;
}

type CollectionGuard =
  | {
      kind: 'array';
      def: Record<string, unknown>;
      prop: 'values' | 'options' | 'items';
      ref: unknown[];
      expected: readonly unknown[];
    }
  | {
      kind: 'record';
      def: Record<string, unknown>;
      prop: 'values';
      ref: Record<string, unknown>;
      expected: ReadonlyArray<readonly [string, unknown]>;
    };

interface CachedProviderSchemaEntry {
  result: ProviderJsonSchemaResult;
  objectGuards: readonly ObjectShapeGuard[];
  collectionGuards: readonly CollectionGuard[];
}

const defaultSchemaCache = new WeakMap<z.ZodTypeAny, CachedProviderSchemaEntry>();
const keepConstraintsSchemaCache = new WeakMap<z.ZodTypeAny, CachedProviderSchemaEntry>();

function deepFreeze<T>(value: T): T {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) {
    return value;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      deepFreeze(value[i]);
    }
  } else {
    for (const child of Object.values(value as Record<string, unknown>)) {
      deepFreeze(child);
    }
  }
  return Object.freeze(value);
}

function isPlainObjectNoProxy(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value) || nodeTypes.isProxy(value)) return false;
  const proto = Object.getPrototypeOf(value) as object | null;
  return proto === Object.prototype || proto === null;
}

function readOwnDataFields(obj: unknown): ReadonlyArray<readonly [string, unknown]> | null {
  if (!isPlainObjectNoProxy(obj)) return null;
  const keys = Object.keys(obj);
  const fields: [string, unknown][] = new Array(keys.length);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i] as string;
    const desc = Object.getOwnPropertyDescriptor(obj, key);
    if (!desc || !desc.enumerable || desc.get !== undefined || desc.set !== undefined) {
      return null;
    }
    fields[i] = [key, desc.value];
  }
  return fields;
}

function readPlainArrayElements(arr: unknown): readonly unknown[] | null {
  if (!Array.isArray(arr) || nodeTypes.isProxy(arr)) return null;
  const len = arr.length;
  const out: unknown[] = new Array(len);
  for (let i = 0; i < len; i += 1) {
    const desc = Object.getOwnPropertyDescriptor(arr, i);
    if (!desc || !desc.enumerable || desc.get !== undefined || desc.set !== undefined) {
      return null;
    }
    out[i] = desc.value;
  }
  return out;
}

function doFieldsMatch(
  actual: ReadonlyArray<readonly [string, unknown]>,
  expected: ReadonlyArray<readonly [string, unknown]>,
): boolean {
  if (actual.length !== expected.length) return false;
  for (let i = 0; i < expected.length; i += 1) {
    const a = actual[i];
    const e = expected[i];
    if (!a || !e || a[0] !== e[0] || !Object.is(a[1], e[1])) return false;
  }
  return true;
}

function doesLivePlainObjectMatch(
  obj: unknown,
  expected: ReadonlyArray<readonly [string, unknown]>,
): boolean {
  if (!isPlainObjectNoProxy(obj)) return false;
  const keys = Object.keys(obj);
  if (keys.length !== expected.length) return false;
  for (let i = 0; i < expected.length; i += 1) {
    const e = expected[i];
    if (!e || keys[i] !== e[0]) return false;
    const desc = Object.getOwnPropertyDescriptor(obj, e[0]);
    if (!desc || !desc.enumerable || desc.get !== undefined || desc.set !== undefined) {
      return false;
    }
    if (!Object.is(desc.value, e[1])) return false;
  }
  return true;
}

function doesLiveArrayMatch(arr: unknown, expected: readonly unknown[]): boolean {
  if (!Array.isArray(arr) || nodeTypes.isProxy(arr) || arr.length !== expected.length) {
    return false;
  }
  for (let i = 0; i < expected.length; i += 1) {
    const desc = Object.getOwnPropertyDescriptor(arr, i);
    if (!desc || !desc.enumerable || desc.get !== undefined || desc.set !== undefined) {
      return false;
    }
    if (!Object.is(desc.value, expected[i])) return false;
  }
  return true;
}

function isStaticZodShapeFn(fn: unknown): fn is () => unknown {
  if (typeof fn !== 'function' || nodeTypes.isProxy(fn)) return false;
  try {
    return STATIC_ZOD_OBJECT_SHAPE_SOURCES.has(Function.prototype.toString.call(fn));
  } catch {
    return false;
  }
}

function validateCollectionGuards(guards: readonly CollectionGuard[]): boolean {
  for (let i = 0; i < guards.length; i += 1) {
    const g = guards[i];
    if (!g) continue;
    const desc = Object.getOwnPropertyDescriptor(g.def, g.prop);
    if (!desc || desc.get !== undefined || desc.set !== undefined) return false;
    const current = desc.value;
    if (current !== g.ref) return false;
    if (g.kind === 'array') {
      if (!doesLiveArrayMatch(current, g.expected)) return false;
    } else if (!doesLivePlainObjectMatch(current, g.expected)) {
      return false;
    }
  }
  return true;
}

/**
 * Validate a cached static schema entry in strictly O(N) linear time across all recorded
 * collection and object shape guards.
 */
function validateCachedEntry(entry: CachedProviderSchemaEntry): boolean {
  if (!validateCollectionGuards(entry.collectionGuards)) return false;
  for (let i = 0; i < entry.objectGuards.length; i += 1) {
    const g = entry.objectGuards[i];
    if (!g) continue;
    if (g.def.shape !== g.shapeFn) return false;
    let raw: unknown;
    try {
      raw = g.shapeFn();
    } catch {
      return false;
    }
    if (!doesLivePlainObjectMatch(raw, g.expectedFields)) return false;
  }
  return true;
}

/**
 * Convert a Zod schema into provider-safe JSON Schema (Anthropic / OpenAI structured output),
 * enforcing complexity limits. The result belongs to the caller, who may change it.
 */
export function zodToProviderJsonSchema(
  zodSchema: z.ZodTypeAny,
  options: ProviderJsonSchemaOptions = {},
): ProviderJsonSchemaResult {
  const result = sharedProviderJsonSchema(zodSchema, options);
  return Object.isFrozen(result) ? { ...result, schema: cloneJsonValue(result.schema) } : result;
}

/**
 * @internal As `zodToProviderJsonSchema`, but static schemas (cached with O(N) live guard
 * validation) return one shared, deeply frozen result.
 */
export function sharedProviderJsonSchema(
  zodSchema: z.ZodTypeAny,
  options: ProviderJsonSchemaOptions = {},
): ProviderJsonSchemaResult {
  const keepConstraints = options.keepConstraints === true;
  const cache = keepConstraints ? keepConstraintsSchemaCache : defaultSchemaCache;

  const cached = cache.get(zodSchema);
  if (cached) {
    if (validateCachedEntry(cached)) {
      return cached.result;
    }
    cache.delete(zodSchema);
  }

  let isCacheable = true;
  const objectGuards: ObjectShapeGuard[] = [];
  const objectGuardsByDef = new Map<unknown, ObjectShapeGuard>();
  const collectionGuards: CollectionGuard[] = [];
  const collectionGuardDefs = new Set<unknown>();

  const readOwnDataProp = (
    def: Record<string, unknown>,
    prop: string,
  ): { ok: true; value: unknown } | { ok: false } => {
    const desc = Object.getOwnPropertyDescriptor(def, prop);
    if (!desc || desc.get !== undefined || desc.set !== undefined) {
      return { ok: false };
    }
    return { ok: true, value: desc.value };
  };

  const recordArrayCollection = (
    def: Record<string, unknown>,
    prop: 'values' | 'options' | 'items',
  ): boolean => {
    if (collectionGuardDefs.has(def)) return true;
    const rawProp = readOwnDataProp(def, prop);
    if (!rawProp.ok) {
      isCacheable = false;
      return false;
    }
    const rawArr = rawProp.value;
    const snapshot = readPlainArrayElements(rawArr);
    if (snapshot === null) {
      isCacheable = false;
      return false;
    }
    collectionGuardDefs.add(def);
    collectionGuards.push({
      kind: 'array',
      def,
      prop,
      ref: rawArr as unknown[],
      expected: snapshot,
    });
    return true;
  };

  const recordNativeEnumCollection = (def: Record<string, unknown>): boolean => {
    if (collectionGuardDefs.has(def)) return true;
    const rawProp = readOwnDataProp(def, 'values');
    if (!rawProp.ok) {
      isCacheable = false;
      return false;
    }
    const vals = rawProp.value;
    const fields = readOwnDataFields(vals);
    if (fields === null) {
      isCacheable = false;
      return false;
    }
    collectionGuardDefs.add(def);
    collectionGuards.push({
      kind: 'record',
      def,
      prop: 'values',
      ref: vals as Record<string, unknown>,
      expected: fields,
    });
    return true;
  };

  const raw = zodToJsonSchema(zodSchema, {
    $refStrategy: 'none',
    target: 'jsonSchema7',
    override(def, refs) {
      if (!isCacheable) return ignoreOverride;
      const defRecord = def as unknown as Record<string, unknown>;
      const typeName = defRecord.typeName;
      if (typeof typeName !== 'string') {
        isCacheable = false;
        return ignoreOverride;
      }
      if (UNCACHEABLE_TYPE_NAMES.has(typeName)) {
        isCacheable = false;
        return ignoreOverride;
      }
      if (typeName === 'ZodUnion' || typeName === 'ZodDiscriminatedUnion') {
        if (!recordArrayCollection(defRecord, 'options') || !isCacheable) {
          return ignoreOverride;
        }
        // `zod-to-json-schema`'s all-enum / all-primitive union fast path reads constituent
        // `option._def.values` directly without invoking `override` on each member. Guard
        // constituent `ZodEnum` / `ZodNativeEnum` option collections explicitly here.
        const opts = defRecord.options;
        if (Array.isArray(opts) && !nodeTypes.isProxy(opts)) {
          for (let i = 0; i < opts.length; i += 1) {
            const optDesc = Object.getOwnPropertyDescriptor(opts, i);
            if (!optDesc || optDesc.get !== undefined || optDesc.set !== undefined) {
              isCacheable = false;
              break;
            }
            const opt = optDesc.value;
            if (typeof opt !== 'object' || opt === null || nodeTypes.isProxy(opt)) {
              isCacheable = false;
              break;
            }
            const optDefDesc = Object.getOwnPropertyDescriptor(opt, '_def');
            if (!optDefDesc || optDefDesc.get !== undefined || optDefDesc.set !== undefined) {
              isCacheable = false;
              break;
            }
            const optDef = optDefDesc.value;
            if (!isRecord(optDef) || nodeTypes.isProxy(optDef)) {
              isCacheable = false;
              break;
            }
            if (optDef.typeName === 'ZodEnum') {
              if (!recordArrayCollection(optDef, 'values')) break;
            } else if (optDef.typeName === 'ZodNativeEnum') {
              if (!recordNativeEnumCollection(optDef)) break;
            }
          }
        }
        return ignoreOverride;
      }
      if (typeName === 'ZodTuple') {
        recordArrayCollection(defRecord, 'items');
        return ignoreOverride;
      }
      if (typeName === 'ZodEnum') {
        recordArrayCollection(defRecord, 'values');
        return ignoreOverride;
      }
      if (typeName === 'ZodNativeEnum') {
        recordNativeEnumCollection(defRecord);
        return ignoreOverride;
      }
      if (typeName !== 'ZodObject') {
        return ignoreOverride;
      }

      const shapeFn = defRecord.shape;
      if (!isStaticZodShapeFn(shapeFn)) {
        isCacheable = false;
        return ignoreOverride;
      }
      // Match zod-to-json-schema's recursion detection: recursive schemas bypass caching.
      const seenItem = refs.seen.get(def);
      if (
        seenItem &&
        seenItem.path.length < refs.currentPath.length &&
        seenItem.path.every((value, index) => refs.currentPath[index] === value)
      ) {
        isCacheable = false;
        return ignoreOverride;
      }

      const rawShape = shapeFn();
      const expectedFields = readOwnDataFields(rawShape);
      if (expectedFields === null) {
        isCacheable = false;
      } else {
        const existing = objectGuardsByDef.get(defRecord);
        if (existing) {
          if (!doFieldsMatch(expectedFields, existing.expectedFields)) {
            isCacheable = false;
          }
        } else {
          const guard: ObjectShapeGuard = {
            def: defRecord,
            shapeFn,
            rawShape: rawShape as Record<string, unknown>,
            expectedFields,
          };
          objectGuards.push(guard);
          objectGuardsByDef.set(defRecord, guard);
        }
      }

      const newItem: Seen = { def, path: refs.currentPath, jsonSchema: undefined };
      refs.seen.set(def, newItem);
      const overriddenDef = {
        ...(def as Parameters<typeof parseObjectDef>[0]),
        shape: (() => rawShape) as Parameters<typeof parseObjectDef>[0]['shape'],
      };
      const jsonSchema: JsonSchema7Type = parseObjectDef(overriddenDef, refs);
      if (def.description) {
        jsonSchema.description = def.description;
      }
      newItem.jsonSchema = jsonSchema;
      return jsonSchema;
    },
  });

  const state: NormalizationState = {
    promptName: options.promptName,
    keepConstraints,
    optionalParameterCount: 0,
    unionParameterCount: 0,
    hasDefault: false,
  };
  const normalized = normalizeSchemaNode(raw, '#', state);

  if (!isRecord(normalized)) {
    fail('top-level schema must be an object', state);
  }
  if (state.optionalParameterCount > 24) {
    fail(
      `structured-output schema has ${state.optionalParameterCount} optional parameters; Anthropic limit is 24`,
      state,
    );
  }
  if (state.unionParameterCount > 16) {
    fail(
      `structured-output schema has ${state.unionParameterCount} union parameters; Anthropic limit is 16`,
      state,
    );
  }

  const result: ProviderJsonSchemaResult = {
    schema: normalized,
    optionalParameterCount: state.optionalParameterCount,
    unionParameterCount: state.unionParameterCount,
  };

  // Re-verify stability post-conversion without re-invoking any `shapeFn` so mid-conversion
  // mutations never enter the cache.
  const allShapesStable = (): boolean => {
    for (let i = 0; i < objectGuards.length; i += 1) {
      const g = objectGuards[i];
      if (!g) continue;
      if (g.def.shape !== g.shapeFn) return false;
      if (!doesLivePlainObjectMatch(g.rawShape, g.expectedFields)) return false;
    }
    return true;
  };

  if (
    !isCacheable ||
    state.hasDefault ||
    !validateCollectionGuards(collectionGuards) ||
    !allShapesStable()
  ) {
    return result;
  }

  const frozen = deepFreeze(result);
  cache.set(zodSchema, { result: frozen, objectGuards, collectionGuards });
  return frozen;
}
