import type { z } from 'zod';
import {
  ignoreOverride,
  type JsonSchema7Type,
  parseObjectDef,
  type Seen,
  zodToJsonSchema,
} from 'zod-to-json-schema';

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
      key === 'allOf' ||
      key === 'default'
    ) {
      continue;
    }
    if (isRecord(child) || Array.isArray(child)) {
      schema[key] = normalizeSchemaNode(child, `${path}.${key}`, state);
    }
  }

  return schema;
}

interface ObjectShapeGuard {
  def: unknown;
  shapeFn: () => unknown;
  expectedFields: ReadonlyArray<readonly [string, unknown]>;
  ancestorCollections: readonly CollectionGuard[];
}

const EMPTY_COLLECTION_GUARDS: readonly CollectionGuard[] = Object.freeze([]);

type CollectionGuard =
  | {
      kind: 'array';
      ref: unknown[];
      expected: readonly unknown[];
    }
  | {
      kind: 'record';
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

function isPlainShapeObject(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

interface ObjectShapeSnapshot {
  snapshot: unknown;
  expectedFields: Array<readonly [string, unknown]> | null;
}

function createObjectShapeSnapshot(shape: unknown): ObjectShapeSnapshot {
  if (!isPlainShapeObject(shape)) {
    return { snapshot: shape, expectedFields: null };
  }

  const keys = Object.keys(shape);
  const expectedFields: Array<readonly [string, unknown]> = [];
  const snapshotShape: Record<string, unknown> = Object.create(null);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (key === undefined) {
      return { snapshot: shape, expectedFields: null };
    }
    const desc = Object.getOwnPropertyDescriptor(shape, key);
    if (!desc || !desc.enumerable || desc.get !== undefined || desc.set !== undefined) {
      return { snapshot: shape, expectedFields: null };
    }
    expectedFields.push([key, desc.value]);
    snapshotShape[key] = desc.value;
  }

  return { snapshot: snapshotShape, expectedFields };
}

function doFieldsMatch(
  actualFields: ReadonlyArray<readonly [string, unknown]>,
  expectedFields: ReadonlyArray<readonly [string, unknown]>,
): boolean {
  if (actualFields.length !== expectedFields.length) return false;

  for (let i = 0; i < expectedFields.length; i += 1) {
    const expected = expectedFields[i];
    const actual = actualFields[i];
    if (!expected || !actual || actual[0] !== expected[0] || !Object.is(actual[1], expected[1])) {
      return false;
    }
  }

  return true;
}

function validateObjectGuards(
  objectGuards: readonly ObjectShapeGuard[],
  collectionGuards: readonly CollectionGuard[],
  prefetchedShapes: Map<unknown, ObjectShapeSnapshot>,
): boolean {
  const hasCollections = collectionGuards.length > 0;
  // Validate all collections once up front so external mutations (e.g. enum/union edits)
  // are caught before running any shape getters, in O(collections) instead of O(objects * collections).
  if (hasCollections && !validateCollectionGuards(collectionGuards)) {
    return false;
  }
  for (let i = 0; i < objectGuards.length; i += 1) {
    const guard = objectGuards[i];
    if (!guard) return false;
    // Only revalidate enclosing union/tuple collections before invoking a shape getter inside them,
    // so an earlier `z.late.object()` getter removing a later union/tuple member never invokes the
    // removed member's getter while keeping enum-heavy schemas strictly O(objects + collections).
    if (
      guard.ancestorCollections.length > 0 &&
      !validateCollectionGuards(guard.ancestorCollections)
    ) {
      return false;
    }
    const snap = createObjectShapeSnapshot(guard.shapeFn());
    prefetchedShapes.set(guard.def, snap);
    if (snap.expectedFields === null || !doFieldsMatch(snap.expectedFields, guard.expectedFields)) {
      return false;
    }
  }
  return !hasCollections || validateCollectionGuards(collectionGuards);
}

function snapshotObjectShape(
  def: unknown,
  shapeFn: () => unknown,
  prefetchedShapes: ReadonlyMap<unknown, ObjectShapeSnapshot>,
): ObjectShapeSnapshot {
  const prefetched = prefetchedShapes.get(def);
  if (prefetched !== undefined) {
    return prefetched;
  }
  return createObjectShapeSnapshot(shapeFn());
}

function snapshotPlainArray(arr: unknown): unknown[] | null {
  if (
    !Array.isArray(arr) ||
    Object.getPrototypeOf(arr) !== Array.prototype ||
    Object.getOwnPropertyDescriptor(arr, Symbol.iterator) !== undefined
  ) {
    return null;
  }

  const len = arr.length;
  const expected: unknown[] = new Array(len);
  for (let i = 0; i < len; i += 1) {
    const desc = Object.getOwnPropertyDescriptor(arr, i);
    if (!desc || !desc.enumerable || desc.get !== undefined || desc.set !== undefined) {
      return null;
    }
    expected[i] = desc.value;
  }
  return expected;
}

function doesArrayMatchGuard(arr: unknown[], expected: readonly unknown[]): boolean {
  if (
    Object.getPrototypeOf(arr) !== Array.prototype ||
    Object.getOwnPropertyDescriptor(arr, Symbol.iterator) !== undefined ||
    arr.length !== expected.length
  ) {
    return false;
  }

  for (let i = 0; i < expected.length; i += 1) {
    const desc = Object.getOwnPropertyDescriptor(arr, i);
    if (
      !desc ||
      !desc.enumerable ||
      desc.get !== undefined ||
      desc.set !== undefined ||
      !Object.is(desc.value, expected[i])
    ) {
      return false;
    }
  }
  return true;
}

function snapshotPlainRecord(value: unknown): Array<readonly [string, unknown]> | null {
  if (!isPlainShapeObject(value)) return null;

  const keys = Object.getOwnPropertyNames(value);
  const expected: Array<readonly [string, unknown]> = [];
  for (let i = 0; i < keys.length; i += 1) {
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

function doesRecordMatchGuard(
  ref: Record<string, unknown>,
  expected: ReadonlyArray<readonly [string, unknown]>,
): boolean {
  if (!isPlainShapeObject(ref)) return false;

  const keys = Object.getOwnPropertyNames(ref);
  if (keys.length !== expected.length) return false;
  for (let i = 0; i < expected.length; i += 1) {
    const entry = expected[i];
    if (!entry || keys[i] !== entry[0]) return false;
    const desc = Object.getOwnPropertyDescriptor(ref, entry[0]);
    if (
      !desc ||
      !desc.enumerable ||
      desc.get !== undefined ||
      desc.set !== undefined ||
      !Object.is(desc.value, entry[1])
    ) {
      return false;
    }
  }
  return true;
}

function validateCollectionGuards(collectionGuards: readonly CollectionGuard[]): boolean {
  for (let i = 0; i < collectionGuards.length; i += 1) {
    const guard = collectionGuards[i];
    if (!guard) return false;
    if (guard.kind === 'array') {
      if (!doesArrayMatchGuard(guard.ref, guard.expected)) return false;
    } else if (!doesRecordMatchGuard(guard.ref, guard.expected)) {
      return false;
    }
  }
  return true;
}

function inspectSchemaForCache(
  schema: unknown,
  objectGuards: ObjectShapeGuard[],
  collectionGuards: CollectionGuard[],
  snapshottedShapes: Map<unknown, unknown>,
  prefetchedShapes: ReadonlyMap<unknown, ObjectShapeSnapshot>,
  seen = new Set<unknown>(),
  activeCollectionStack: CollectionGuard[] = [],
): boolean {
  if (typeof schema !== 'object' || schema === null) return true;
  if (seen.has(schema)) return true;
  seen.add(schema);

  const def = (schema as { _def?: unknown })._def;
  if (!isRecord(def)) return true;

  const typeName = def.typeName;
  if (
    typeName === 'ZodDefault' ||
    typeName === 'ZodLazy' ||
    typeName === 'ZodEffects' ||
    typeName === 'ZodCatch'
  ) {
    return false;
  }

  switch (typeName) {
    case 'ZodObject': {
      if (typeof def.shape !== 'function') return false;
      const shapeFn = def.shape as () => unknown;
      const { snapshot, expectedFields } = snapshotObjectShape(def, shapeFn, prefetchedShapes);
      snapshottedShapes.set(def, snapshot);
      if (expectedFields === null) {
        return false;
      }

      objectGuards.push({
        def,
        shapeFn,
        expectedFields,
        ancestorCollections:
          activeCollectionStack.length > 0 ? [...activeCollectionStack] : EMPTY_COLLECTION_GUARDS,
      });

      for (let i = 0; i < expectedFields.length; i += 1) {
        if (
          i > 0 &&
          activeCollectionStack.length > 0 &&
          !validateCollectionGuards(activeCollectionStack)
        ) {
          return false;
        }
        const field = expectedFields[i];
        if (!field) return false;
        if (
          !inspectSchemaForCache(
            field[1],
            objectGuards,
            collectionGuards,
            snapshottedShapes,
            prefetchedShapes,
            seen,
            activeCollectionStack,
          )
        ) {
          return false;
        }
      }
      if (activeCollectionStack.length > 0 && !validateCollectionGuards(activeCollectionStack)) {
        return false;
      }
      return inspectSchemaForCache(
        def.catchall,
        objectGuards,
        collectionGuards,
        snapshottedShapes,
        prefetchedShapes,
        seen,
        activeCollectionStack,
      );
    }
    case 'ZodEnum': {
      const expected = snapshotPlainArray(def.values);
      if (expected === null) return false;
      collectionGuards.push({ kind: 'array', ref: def.values as unknown[], expected });
      return true;
    }
    case 'ZodNativeEnum': {
      const expected = snapshotPlainRecord(def.values);
      if (expected === null) return false;
      collectionGuards.push({
        kind: 'record',
        ref: def.values as Record<string, unknown>,
        expected,
      });
      return true;
    }
    case 'ZodArray':
    case 'ZodBranded':
    case 'ZodPromise':
      return inspectSchemaForCache(
        def.type,
        objectGuards,
        collectionGuards,
        snapshottedShapes,
        prefetchedShapes,
        seen,
        activeCollectionStack,
      );
    case 'ZodOptional':
    case 'ZodNullable':
    case 'ZodReadonly':
      return inspectSchemaForCache(
        def.innerType,
        objectGuards,
        collectionGuards,
        snapshottedShapes,
        prefetchedShapes,
        seen,
        activeCollectionStack,
      );
    case 'ZodTuple': {
      const expectedItems = snapshotPlainArray(def.items);
      if (expectedItems === null) return false;
      const guard: CollectionGuard = {
        kind: 'array',
        ref: def.items as unknown[],
        expected: expectedItems,
      };
      collectionGuards.push(guard);
      activeCollectionStack.push(guard);
      try {
        for (let i = 0; i < expectedItems.length; i += 1) {
          if (i > 0 && !validateCollectionGuards(activeCollectionStack)) {
            return false;
          }
          if (
            !inspectSchemaForCache(
              expectedItems[i],
              objectGuards,
              collectionGuards,
              snapshottedShapes,
              prefetchedShapes,
              seen,
              activeCollectionStack,
            )
          ) {
            return false;
          }
        }
        if (!validateCollectionGuards(activeCollectionStack)) {
          return false;
        }
        return inspectSchemaForCache(
          def.rest,
          objectGuards,
          collectionGuards,
          snapshottedShapes,
          prefetchedShapes,
          seen,
          activeCollectionStack,
        );
      } finally {
        activeCollectionStack.pop();
      }
    }
    case 'ZodUnion':
    case 'ZodDiscriminatedUnion': {
      const expectedOptions = snapshotPlainArray(def.options);
      if (expectedOptions === null) return false;
      const guard: CollectionGuard = {
        kind: 'array',
        ref: def.options as unknown[],
        expected: expectedOptions,
      };
      collectionGuards.push(guard);
      activeCollectionStack.push(guard);
      try {
        for (let i = 0; i < expectedOptions.length; i += 1) {
          if (i > 0 && !validateCollectionGuards(activeCollectionStack)) {
            return false;
          }
          if (
            !inspectSchemaForCache(
              expectedOptions[i],
              objectGuards,
              collectionGuards,
              snapshottedShapes,
              prefetchedShapes,
              seen,
              activeCollectionStack,
            )
          ) {
            return false;
          }
        }
        return true;
      } finally {
        activeCollectionStack.pop();
      }
    }
    case 'ZodIntersection':
      return (
        inspectSchemaForCache(
          def.left,
          objectGuards,
          collectionGuards,
          snapshottedShapes,
          prefetchedShapes,
          seen,
          activeCollectionStack,
        ) &&
        inspectSchemaForCache(
          def.right,
          objectGuards,
          collectionGuards,
          snapshottedShapes,
          prefetchedShapes,
          seen,
          activeCollectionStack,
        )
      );
    case 'ZodRecord':
    case 'ZodMap':
      return (
        inspectSchemaForCache(
          def.keyType,
          objectGuards,
          collectionGuards,
          snapshottedShapes,
          prefetchedShapes,
          seen,
          activeCollectionStack,
        ) &&
        inspectSchemaForCache(
          def.valueType,
          objectGuards,
          collectionGuards,
          snapshottedShapes,
          prefetchedShapes,
          seen,
          activeCollectionStack,
        )
      );
    case 'ZodSet':
      return inspectSchemaForCache(
        def.valueType,
        objectGuards,
        collectionGuards,
        snapshottedShapes,
        prefetchedShapes,
        seen,
        activeCollectionStack,
      );
    case 'ZodPipeline':
      return (
        inspectSchemaForCache(
          def.in,
          objectGuards,
          collectionGuards,
          snapshottedShapes,
          prefetchedShapes,
          seen,
          activeCollectionStack,
        ) &&
        inspectSchemaForCache(
          def.out,
          objectGuards,
          collectionGuards,
          snapshottedShapes,
          prefetchedShapes,
          seen,
          activeCollectionStack,
        )
      );
    case 'ZodFunction':
      return (
        inspectSchemaForCache(
          def.args,
          objectGuards,
          collectionGuards,
          snapshottedShapes,
          prefetchedShapes,
          seen,
          activeCollectionStack,
        ) &&
        inspectSchemaForCache(
          def.returns,
          objectGuards,
          collectionGuards,
          snapshottedShapes,
          prefetchedShapes,
          seen,
          activeCollectionStack,
        )
      );
    default:
      return true;
  }
}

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

export function zodToProviderJsonSchema(
  zodSchema: z.ZodTypeAny,
  options: ProviderJsonSchemaOptions = {},
): ProviderJsonSchemaResult {
  const keepConstraints = options.keepConstraints === true;
  const cache = keepConstraints ? keepConstraintsSchemaCache : defaultSchemaCache;
  const prefetchedShapes = new Map<unknown, ObjectShapeSnapshot>();
  const cached = cache.get(zodSchema);
  if (cached) {
    // Revalidate collection guards before each object shape getter and once after,
    // so neither external mutations nor a live earlier `z.late.object()` getter can
    // invoke a removed union/tuple member's getter or leave stale collection shapes.
    if (validateObjectGuards(cached.objectGuards, cached.collectionGuards, prefetchedShapes)) {
      return cached.result;
    }
    cache.delete(zodSchema);
  }

  const objectGuards: ObjectShapeGuard[] = [];
  const collectionGuards: CollectionGuard[] = [];
  const snapshottedShapes = new Map<unknown, unknown>();
  const isCacheable = inspectSchemaForCache(
    zodSchema,
    objectGuards,
    collectionGuards,
    snapshottedShapes,
    prefetchedShapes,
  );

  const raw = zodToJsonSchema(zodSchema, {
    $refStrategy: 'none',
    target: 'jsonSchema7',
    override(def, refs, seenItem, forceResolution) {
      const hasSnapshot = snapshottedShapes.has(def);
      const objectShapeFn =
        !hasSnapshot &&
        isRecord(def) &&
        def.typeName === 'ZodObject' &&
        typeof def.shape === 'function'
          ? (def.shape as () => unknown)
          : null;
      if (!hasSnapshot && objectShapeFn === null) {
        return ignoreOverride;
      }
      if (
        seenItem &&
        !forceResolution &&
        seenItem.path.length < refs.currentPath.length &&
        seenItem.path.every((value, index) => refs.currentPath[index] === value)
      ) {
        return ignoreOverride;
      }
      let snapshottedShape: unknown;
      if (hasSnapshot) {
        snapshottedShape = snapshottedShapes.get(def);
      } else if (objectShapeFn !== null) {
        const { snapshot } = snapshotObjectShape(def, objectShapeFn, prefetchedShapes);
        snapshottedShapes.set(def, snapshot);
        snapshottedShape = snapshot;
      }
      const newItem: Seen = { def, path: refs.currentPath, jsonSchema: undefined };
      refs.seen.set(def, newItem);
      const overriddenDef = {
        ...(def as Parameters<typeof parseObjectDef>[0]),
        shape: (() => snapshottedShape) as Parameters<typeof parseObjectDef>[0]['shape'],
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
  // Conversion reads live collections, so skip caching if a shape getter changed one after
  // its guard was captured; otherwise the output would be stored under a mismatched guard.
  if (!isCacheable || state.hasDefault || !validateCollectionGuards(collectionGuards)) {
    return result;
  }
  const frozen = deepFreeze(result);
  cache.set(zodSchema, { result: frozen, objectGuards, collectionGuards });
  return frozen;
}
