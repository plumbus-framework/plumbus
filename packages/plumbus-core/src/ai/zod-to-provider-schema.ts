import { types as nodeTypes } from 'node:util';
import type { z } from 'zod';
import {
  ignoreOverride,
  type JsonSchema7Type,
  parseEnumDef,
  parseNativeEnumDef,
  parseObjectDef,
  parseTupleDef,
  parseUnionDef,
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
      // Clone plain default data so caller mutations on the returned schema cannot alias
      // and corrupt the application's Zod `.default(...)` object, without normalizing
      // schema keywords inside the default value.
      schema.default = cloneDefaultValue(child);
      continue;
    }
    if (isRecord(child) || Array.isArray(child)) {
      schema[key] = normalizeSchemaNode(child, `${path}.${key}`, state);
    }
  }

  return schema;
}

type AncestorSlotGuard =
  | {
      kind: 'array';
      def: Record<string, unknown>;
      prop: 'options' | 'items';
      ref: unknown[];
      index: number;
      expected: unknown;
    }
  | {
      kind: 'object';
      def: unknown;
      ref: Record<string, unknown>;
      key: string;
      expected: unknown;
    };

interface ObjectShapeGuard {
  def: unknown;
  shapeFn: () => unknown;
  rawShape: Record<string, unknown>;
  expectedFields: ReadonlyArray<readonly [string, unknown]>;
  ancestorSlots: readonly AncestorSlotGuard[];
  hasObjectChildren: boolean;
  occurrenceGuardIndices?: number[];
}

const EMPTY_ANCESTOR_SLOTS: readonly AncestorSlotGuard[] = Object.freeze([]);

type CollectionGuard =
  | {
      kind: 'array';
      def: Record<string, unknown>;
      prop: 'values' | 'options' | 'items';
      ref: unknown[];
      expected: readonly unknown[];
      completedAtGuardIndex?: number;
      occurrenceGuardIndices?: number[];
    }
  | {
      kind: 'record';
      def: Record<string, unknown>;
      prop: 'values';
      ref: Record<string, unknown>;
      expected: ReadonlyArray<readonly [string, unknown]>;
      completedAtGuardIndex?: number;
      occurrenceGuardIndices?: number[];
    };

interface CachedProviderSchemaEntry {
  result: ProviderJsonSchemaResult;
  objectGuards: readonly ObjectShapeGuard[];
  collectionGuards: readonly CollectionGuard[];
}

const defaultSchemaCache = new WeakMap<z.ZodTypeAny, CachedProviderSchemaEntry>();
const keepConstraintsSchemaCache = new WeakMap<z.ZodTypeAny, CachedProviderSchemaEntry>();

function isPlainShapeObject(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value) || nodeTypes.isProxy(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

interface ObjectShapeSnapshot {
  snapshot: unknown;
  rawShape: Record<string, unknown> | null;
  expectedFields: Array<readonly [string, unknown]> | null;
  originalKeys?: readonly string[];
  preservedFields?: ReadonlyMap<string, unknown>;
  liveHybridShape?: Record<string, unknown>;
}

function createObjectShapeSnapshot(shape: unknown): ObjectShapeSnapshot {
  if (!isPlainShapeObject(shape)) {
    return { snapshot: shape, rawShape: null, expectedFields: null };
  }

  const keys = Object.keys(shape);
  const expectedFields: Array<readonly [string, unknown]> = [];
  const snapshotShape: Record<string, unknown> = Object.create(null);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (key === undefined) {
      return { snapshot: shape, rawShape: null, expectedFields: null };
    }
    const desc = Object.getOwnPropertyDescriptor(shape, key);
    if (!desc || !desc.enumerable || desc.get !== undefined || desc.set !== undefined) {
      return { snapshot: shape, rawShape: null, expectedFields: null };
    }
    expectedFields.push([key, desc.value]);
    snapshotShape[key] = desc.value;
  }

  return { snapshot: snapshotShape, rawShape: shape, expectedFields };
}

function doesArraySlotMatch(arr: unknown[], index: number, expected: unknown): boolean {
  if (
    nodeTypes.isProxy(arr) ||
    Object.getPrototypeOf(arr) !== Array.prototype ||
    Object.getOwnPropertyDescriptor(arr, Symbol.iterator) !== undefined ||
    index >= arr.length
  ) {
    return false;
  }
  const desc = Object.getOwnPropertyDescriptor(arr, index);
  return (
    desc !== undefined &&
    desc.enumerable === true &&
    desc.get === undefined &&
    desc.set === undefined &&
    Object.is(desc.value, expected)
  );
}

function doesObjectSlotMatch(
  obj: Record<string, unknown>,
  key: string,
  expected: unknown,
): boolean {
  if (!isPlainShapeObject(obj)) return false;
  const desc = Object.getOwnPropertyDescriptor(obj, key);
  return (
    desc !== undefined &&
    desc.enumerable === true &&
    desc.get === undefined &&
    desc.set === undefined &&
    Object.is(desc.value, expected)
  );
}

function validateAncestorSlots(
  ancestorSlots: readonly AncestorSlotGuard[],
  liveRawShapes?: ReadonlyMap<unknown, Record<string, unknown>>,
): boolean {
  for (let i = 0; i < ancestorSlots.length; i += 1) {
    const slot = ancestorSlots[i];
    if (!slot) return false;
    if (slot.kind === 'array') {
      if (slot.def[slot.prop] !== slot.ref) return false;
      if (!doesArraySlotMatch(slot.ref, slot.index, slot.expected)) return false;
    } else {
      const target = liveRawShapes?.get(slot.def) ?? slot.ref;
      if (!doesObjectSlotMatch(target, slot.key, slot.expected)) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Re-snapshot any prefetched/snapshotted object whose live `rawShape` was mutated
 * after its `shapeFn()` ran (e.g. an earlier field removed/replaced a sibling on a
 * parent or grandparent shape), without calling `shapeFn()` a second time.
 *
 * Fields already visited before the mutation occurred (indices `< visitedCount`) keep
 * their snapshotted value from when they were visited, matching `origin/main`'s
 * left-to-right evaluation order so a later child mutating an earlier field does not
 * overwrite the earlier field.
 */
function refreshMutatedSnapshots(
  snapshots: Map<unknown, ObjectShapeSnapshot>,
  excludeShared: ReadonlySet<Record<string, unknown>>,
  visitedFieldCounts?: ReadonlyMap<unknown, number>,
): boolean {
  let mutated = false;
  for (const [def, snap] of snapshots) {
    if (snap.rawShape === null || excludeShared.has(snap.rawShape)) continue;
    const rawShape = snap.rawShape;
    const visitedCount = visitedFieldCounts?.get(def);
    const currentExpected = snap.expectedFields;
    const originalKeys: readonly string[] | null =
      snap.originalKeys ?? (currentExpected !== null ? currentExpected.map((p) => p[0]) : null);
    if (visitedCount !== undefined && originalKeys !== null) {
      // Always walk the original key list from when `shapeFn()` first returned (carried across
      // multiple refreshes) so unvisited fields that became accessors or were deleted-and-readded
      // are never dropped, while earlier visited fields `< visitedCount` keep their preserved
      // values without invoking any replacement getters.
      const limit = Math.min(visitedCount, originalKeys.length);
      const expectedByKey = new Map<string, unknown>();
      if (currentExpected !== null) {
        for (let i = 0; i < currentExpected.length; i += 1) {
          const pair = currentExpected[i];
          if (pair) expectedByKey.set(pair[0], pair[1]);
        }
      }
      let changed =
        snap.liveHybridShape !== undefined ||
        currentExpected === null ||
        !isPlainShapeObject(rawShape) ||
        Object.keys(rawShape).length !== currentExpected.length;
      if (!changed && currentExpected !== null) {
        for (let i = 0; i < currentExpected.length; i += 1) {
          const pair = currentExpected[i];
          if (!pair) {
            changed = true;
            break;
          }
          const desc = Object.getOwnPropertyDescriptor(rawShape, pair[0]);
          if (
            !desc ||
            !desc.enumerable ||
            desc.get !== undefined ||
            desc.set !== undefined ||
            !Object.is(desc.value, pair[1])
          ) {
            changed = true;
            break;
          }
        }
      }
      if (!changed) continue;
      mutated = true;
      const mergedShape: Record<string, unknown> = Object.create(null);
      const mergedFields: Array<readonly [string, unknown]> = [];
      const liveHybridShape: Record<string, unknown> = Object.create(null);
      const preservedFields = new Map<string, unknown>(snap.preservedFields);
      // Preserve already-visited keys in their original order without touching rawShape.
      for (let i = 0; i < limit; i += 1) {
        const key = originalKeys[i];
        if (key === undefined) continue;
        if (preservedFields.has(key)) {
          const val = preservedFields.get(key);
          mergedShape[key] = val;
          mergedFields.push([key, val]);
          liveHybridShape[key] = val;
        } else if (expectedByKey.has(key)) {
          const val = expectedByKey.get(key);
          preservedFields.set(key, val);
          mergedShape[key] = val;
          mergedFields.push([key, val]);
          liveHybridShape[key] = val;
        } else {
          Object.defineProperty(liveHybridShape, key, {
            enumerable: true,
            configurable: true,
            get: () => (Object.hasOwn(rawShape, key) ? rawShape[key] : undefined),
          });
        }
      }
      // For remaining original keys (matching for..in semantics so newly added keys appear
      // on the next call), read live from rawShape so accessors and deleted-then-readded
      // siblings are evaluated identically to `origin/main`.
      for (let i = limit; i < originalKeys.length; i += 1) {
        const key = originalKeys[i];
        if (key === undefined) continue;
        if (Object.hasOwn(rawShape, key)) {
          const desc = Object.getOwnPropertyDescriptor(rawShape, key);
          if (desc?.enumerable && desc.get === undefined && desc.set === undefined) {
            mergedShape[key] = desc.value;
            mergedFields.push([key, desc.value]);
          }
        }
        Object.defineProperty(liveHybridShape, key, {
          enumerable: true,
          configurable: true,
          get: () => (Object.hasOwn(rawShape, key) ? rawShape[key] : undefined),
        });
      }
      snapshots.set(def, {
        snapshot: mergedShape,
        rawShape,
        expectedFields: mergedFields,
        originalKeys,
        preservedFields,
        liveHybridShape,
      });
      continue;
    }

    const current = createObjectShapeSnapshot(rawShape);
    if (
      snap.expectedFields === null ||
      current.expectedFields === null ||
      !doFieldsMatch(current.expectedFields, snap.expectedFields)
    ) {
      mutated = true;
      snapshots.set(def, current);
    }
  }
  return mutated;
}

function collectSharedRawShapes(...maps: readonly ReadonlyMap<unknown, ObjectShapeSnapshot>[]): {
  owners: Map<Record<string, unknown>, { def: unknown; snap: ObjectShapeSnapshot }>;
  shared: Set<Record<string, unknown>>;
} {
  const owners = new Map<Record<string, unknown>, { def: unknown; snap: ObjectShapeSnapshot }>();
  const shared = new Set<Record<string, unknown>>();
  for (let m = 0; m < maps.length; m += 1) {
    const map = maps[m];
    if (!map) continue;
    for (const [def, snap] of map) {
      if (snap.rawShape === null) continue;
      const existing = owners.get(snap.rawShape);
      if (existing === undefined) {
        owners.set(snap.rawShape, { def, snap });
      } else if (
        existing.def !== def &&
        (!isRecord(existing.def) || !isRecord(def) || existing.def.shape !== def.shape) &&
        (existing.snap.expectedFields === null ||
          snap.expectedFields === null ||
          !doFieldsMatch(existing.snap.expectedFields, snap.expectedFields))
      ) {
        // Distinct objects with DIFFERENT `shape` functions returning the SAME mutable rawShape
        // with differing field contents (e.g., two `z.late.object()` getters reusing a scratchpad
        // object) must preserve their own snapshots. Distinct wrappers sharing the exact same
        // `shape` function (e.g., `obj.describe(...)`, `obj.strict()`) keep occurrence-tracked
        // live hybrid handling even if first seen after a sibling mutated the shared rawShape.
        shared.add(snap.rawShape);
      }
    }
  }
  return { owners, shared };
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

function doesObjectGuardMatchLive(
  og: ObjectShapeGuard,
  liveRawShapes?: ReadonlyMap<unknown, Record<string, unknown>>,
): boolean {
  if (!isRecord(og.def) || og.def.shape !== og.shapeFn) return false;
  const target = liveRawShapes?.get(og.def) ?? og.rawShape;
  if (!isPlainShapeObject(target)) return false;
  const keys = Object.keys(target);
  if (keys.length !== og.expectedFields.length) return false;
  for (let i = 0; i < og.expectedFields.length; i += 1) {
    const pair = og.expectedFields[i];
    if (!pair || keys[i] !== pair[0]) return false;
    if (!doesObjectSlotMatch(target, pair[0], pair[1])) return false;
  }
  return true;
}

interface SharedShapeFnTracker {
  /** All raw shape objects previously returned by a given `shapeFn`. */
  rawsByFn: Map<() => unknown, Set<Record<string, unknown>>>;
  /** Descriptor-level field signatures (never invoking getters) right after the last tracked `shapeFn()` returned this raw shape. */
  lastFieldsByRaw: Map<Record<string, unknown>, ReadonlyArray<readonly [string, unknown]> | null>;
  /** Raw shapes mutated IN-PLACE by a shared `shapeFn` call. */
  mutated: Set<Record<string, unknown>>;
  /** External (sibling-driven) per-key field additions/replacements/deletions observed between tracked calls on a raw shape. */
  externalChangesByRaw: Map<
    Record<string, unknown>,
    Map<string, { deleted: true } | { deleted: false; desc: PropertyDescriptor }>
  >;
}

/**
 * Capture enumerable own property descriptors without invoking any getters, representing
 * accessor descriptors by their getter/setter function pair so adding or modifying sibling
 * properties on an accessor-backed scratchpad is still detected with zero getter calls.
 */
function readDescriptorSignatureWithoutGetters(
  obj: Record<string, unknown>,
): ReadonlyArray<readonly [string, unknown]> | null {
  if (!isPlainShapeObject(obj)) return null;
  const keys = Object.keys(obj);
  const out: [string, unknown][] = [];
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (key === undefined) continue;
    const desc = Object.getOwnPropertyDescriptor(obj, key);
    if (!desc || !desc.enumerable) return null;
    if (desc.get !== undefined || desc.set !== undefined) {
      out.push([key, desc.get ?? desc.set]);
    } else {
      out.push([key, desc.value]);
    }
  }
  return out;
}

function recordExternalDelta(
  rawObj: Record<string, unknown>,
  prevSig: ReadonlyArray<readonly [string, unknown]>,
  curSig: ReadonlyArray<readonly [string, unknown]>,
  tracker: SharedShapeFnTracker,
): void {
  const prevMap = new Map<string, unknown>(prevSig);
  const curMap = new Map<string, unknown>(curSig);
  let changes = tracker.externalChangesByRaw.get(rawObj);
  for (const [k, curVal] of curMap) {
    if (!prevMap.has(k) || !Object.is(prevMap.get(k), curVal)) {
      const desc = Object.getOwnPropertyDescriptor(rawObj, k);
      if (desc) {
        if (!changes) {
          changes = new Map();
          tracker.externalChangesByRaw.set(rawObj, changes);
        }
        changes.set(k, { deleted: false, desc });
      }
    }
  }
  for (const k of prevMap.keys()) {
    if (!curMap.has(k)) {
      if (!changes) {
        changes = new Map();
        tracker.externalChangesByRaw.set(rawObj, changes);
      }
      changes.set(k, { deleted: true });
    }
  }
}

function hasLiveExternalDelta(
  rawShape: Record<string, unknown>,
  tracker: SharedShapeFnTracker,
): boolean {
  if (tracker.externalChangesByRaw.has(rawShape)) return true;
  const lastSig = tracker.lastFieldsByRaw.get(rawShape);
  if (!lastSig) return false;
  const liveSig = readDescriptorSignatureWithoutGetters(rawShape);
  if (!liveSig) return true;
  return !doFieldsMatch(liveSig, lastSig);
}

function isActiveScratchpadShape(
  rawShape: Record<string, unknown>,
  tracker: SharedShapeFnTracker,
): boolean {
  if (!tracker.mutated.has(rawShape)) return false;
  return !hasLiveExternalDelta(rawShape, tracker);
}

/**
 * Build a merged view for a reused scratchpad shape that also received independent external
 * sibling mutations: keep `snap.snapshot`'s own per-definition fields while applying ONLY
 * the keys externally added, replaced, or deleted by sibling mutators.
 */
function buildScratchpadWithExternalChanges(
  baseSnapshot: unknown,
  rawShape: Record<string, unknown>,
  tracker: SharedShapeFnTracker,
): unknown {
  if (!isRecord(baseSnapshot)) return baseSnapshot;
  const merged = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(baseSnapshot)) {
    const desc = Object.getOwnPropertyDescriptor(baseSnapshot, key);
    if (desc) Object.defineProperty(merged, key, { ...desc, configurable: true });
  }
  const recorded = tracker.externalChangesByRaw.get(rawShape);
  if (recorded) {
    for (const [k, change] of recorded) {
      if (change.deleted) {
        delete merged[k];
      } else {
        Object.defineProperty(merged, k, { ...change.desc, configurable: true });
      }
    }
  }
  const lastSig = tracker.lastFieldsByRaw.get(rawShape);
  const liveSig = readDescriptorSignatureWithoutGetters(rawShape);
  if (lastSig && liveSig) {
    const lastMap = new Map<string, unknown>(lastSig);
    const liveMap = new Map<string, unknown>(liveSig);
    for (const [k, liveVal] of liveMap) {
      if (!lastMap.has(k) || !Object.is(lastMap.get(k), liveVal)) {
        const desc = Object.getOwnPropertyDescriptor(rawShape, k);
        if (desc) Object.defineProperty(merged, k, { ...desc, configurable: true });
      }
    }
    for (const k of lastMap.keys()) {
      if (!liveMap.has(k)) {
        delete merged[k];
      }
    }
  }
  return merged;
}

function invokeShapeFnTracked(
  shapeFn: () => unknown,
  tracker: SharedShapeFnTracker,
): ObjectShapeSnapshot {
  const prevRaws = tracker.rawsByFn.get(shapeFn);
  const beforeByRaw = new Map<
    Record<string, unknown>,
    ReadonlyArray<readonly [string, unknown]> | null
  >();
  if (prevRaws) {
    for (const prevRaw of prevRaws) {
      beforeByRaw.set(prevRaw, readDescriptorSignatureWithoutGetters(prevRaw));
    }
  }
  const raw = shapeFn();
  const snap = createObjectShapeSnapshot(raw);
  const rawObj = isRecord(raw) && !nodeTypes.isProxy(raw) ? raw : null;
  if (rawObj !== null) {
    const afterSig = readDescriptorSignatureWithoutGetters(rawObj);
    if (prevRaws?.has(rawObj)) {
      const beforeSig = beforeByRaw.get(rawObj);
      const prevLast = tracker.lastFieldsByRaw.get(rawObj);
      if (prevLast && beforeSig && !doFieldsMatch(beforeSig, prevLast)) {
        // An external sibling mutated `rawObj` between the previous tracked call and this one.
        recordExternalDelta(rawObj, prevLast, beforeSig, tracker);
      }
      if (
        beforeSig === null ||
        afterSig === null ||
        (beforeSig !== undefined && !doFieldsMatch(beforeSig, afterSig))
      ) {
        tracker.mutated.add(rawObj);
      }
    } else {
      let set = prevRaws;
      if (!set) {
        set = new Set();
        tracker.rawsByFn.set(shapeFn, set);
      }
      set.add(rawObj);
    }
    tracker.lastFieldsByRaw.set(rawObj, afterSig);
  }
  return snap;
}

function validateObjectGuards(
  objectGuards: readonly ObjectShapeGuard[],
  collectionGuards: readonly CollectionGuard[],
  prefetchedShapes: Map<unknown, ObjectShapeSnapshot>,
  visitedFieldCounts: Map<unknown, number>,
  visitedArraySlots: Map<unknown, number>,
  completedArrayDefs: Set<unknown>,
  preMutationOccurrences: Map<unknown, number>,
  preMutationObjectOccurrences: Map<unknown, number>,
  shapeFnTracker: SharedShapeFnTracker,
): boolean {
  const hasCollections = collectionGuards.length > 0;
  // Validate all collections once up front so external mutations (e.g. enum/union edits)
  // are caught before running any shape getters, in O(collections).
  if (hasCollections && !validateCollectionGuards(collectionGuards)) {
    return false;
  }
  const liveRawShapes = new Map<unknown, Record<string, unknown>>();
  const guardFieldIndex = new Map<unknown, Map<string, number>>();
  const guardExpectedFieldsMap = new Map<unknown, ReadonlyArray<readonly [string, unknown]>>();
  const arrayCollectionByDef = new Map<unknown, Extract<CollectionGuard, { kind: 'array' }>>();
  const completedCollectionsByGuard = new Map<
    number,
    Extract<CollectionGuard, { kind: 'array' }>[]
  >();
  const occurrencesByGuard = new Map<number, CollectionGuard[]>();
  const objectOccurrencesByGuard = new Map<number, ObjectShapeGuard[]>();
  for (let g = 0; g < objectGuards.length; g += 1) {
    const og = objectGuards[g];
    if (!og?.occurrenceGuardIndices) continue;
    for (let o = 0; o < og.occurrenceGuardIndices.length; o += 1) {
      const gIdx = og.occurrenceGuardIndices[o];
      if (gIdx === undefined || gIdx < 0) continue;
      let oList = objectOccurrencesByGuard.get(gIdx);
      if (!oList) {
        oList = [];
        objectOccurrencesByGuard.set(gIdx, oList);
      }
      oList.push(og);
    }
  }
  if (hasCollections) {
    for (let c = 0; c < collectionGuards.length; c += 1) {
      const cg = collectionGuards[c];
      if (!cg) continue;
      if (cg.kind === 'array') {
        arrayCollectionByDef.set(cg.def, cg);
        if (cg.prop === 'options' || cg.prop === 'items') {
          if (cg.completedAtGuardIndex !== undefined && cg.completedAtGuardIndex >= 0) {
            let list = completedCollectionsByGuard.get(cg.completedAtGuardIndex);
            if (!list) {
              list = [];
              completedCollectionsByGuard.set(cg.completedAtGuardIndex, list);
            }
            list.push(cg);
          }
        }
      }
      if (cg.occurrenceGuardIndices) {
        for (let o = 0; o < cg.occurrenceGuardIndices.length; o += 1) {
          const gIdx = cg.occurrenceGuardIndices[o];
          if (gIdx === undefined || gIdx < 0) continue;
          let oList = occurrencesByGuard.get(gIdx);
          if (!oList) {
            oList = [];
            occurrencesByGuard.set(gIdx, oList);
          }
          oList.push(cg);
        }
      }
    }
  }
  const openObjectStack: unknown[] = [];
  const openArrayStack: Array<{ def: unknown; activeIndex: number }> = [];

  const verifyArraySlotsRange = (
    cg: Extract<CollectionGuard, { kind: 'array' }>,
    fromIndex: number,
    toIndex: number,
  ): boolean => {
    if (!isRecord(cg.def) || cg.def[cg.prop] !== cg.ref || cg.ref.length !== cg.expected.length) {
      return false;
    }
    for (let k = fromIndex; k < toIndex; k += 1) {
      const desc = Object.getOwnPropertyDescriptor(cg.ref, k);
      if (
        !desc ||
        !desc.enumerable ||
        desc.get !== undefined ||
        desc.set !== undefined ||
        !Object.is(desc.value, cg.expected[k])
      ) {
        return false;
      }
    }
    return true;
  };

  const verifyCompletedCollectionsAt = (guardIndex: number): boolean => {
    const completedHere = completedCollectionsByGuard.get(guardIndex);
    if (completedHere) {
      for (let c = 0; c < completedHere.length; c += 1) {
        const cg = completedHere[c];
        if (!cg) continue;
        const prevArr = visitedArraySlots.get(cg.def) ?? 0;
        if (prevArr < cg.expected.length) {
          if (!verifyArraySlotsRange(cg, prevArr, cg.expected.length)) {
            return false;
          }
          visitedArraySlots.set(cg.def, cg.expected.length);
        } else if (cg.expected.length === 0) {
          if (!verifyArraySlotsRange(cg, 0, 0)) {
            return false;
          }
        }
        completedArrayDefs.add(cg.def);
      }
    }
    const occHere = occurrencesByGuard.get(guardIndex);
    if (occHere) {
      for (let o = 0; o < occHere.length; o += 1) {
        const cg = occHere[o];
        if (!cg) continue;
        if (!doesCollectionGuardMatch(cg)) {
          return false;
        }
        preMutationOccurrences.set(cg.def, (preMutationOccurrences.get(cg.def) ?? 0) + 1);
      }
    }
    const objOccHere = objectOccurrencesByGuard.get(guardIndex);
    if (objOccHere) {
      for (let o = 0; o < objOccHere.length; o += 1) {
        const og = objOccHere[o];
        if (!og) continue;
        if (!doesObjectGuardMatchLive(og, liveRawShapes)) {
          return false;
        }
        preMutationObjectOccurrences.set(
          og.def,
          (preMutationObjectOccurrences.get(og.def) ?? 0) + 1,
        );
      }
    }
    return true;
  };

  const finalizeExitedObjects = (currentAncestors: readonly AncestorSlotGuard[]): boolean => {
    const activeDefs = new Set<unknown>();
    const activeArrayIndices = new Map<unknown, number>();
    for (let s = 0; s < currentAncestors.length; s += 1) {
      const slot = currentAncestors[s];
      if (slot && slot.kind === 'object') activeDefs.add(slot.def);
      else if (slot && slot.kind === 'array') activeArrayIndices.set(slot.def, slot.index);
    }
    // Validate completed/trailing union/tuple slots when exiting an array member or collection
    // so an earlier member that detached itself or replaced a trailing non-object slot with a
    // late object invalidates before any subsequent member or outer sibling getter runs.
    while (openArrayStack.length > 0) {
      const topEntry = openArrayStack[openArrayStack.length - 1];
      if (!topEntry) break;
      const activeIdx = activeArrayIndices.get(topEntry.def);
      if (activeIdx === topEntry.activeIndex) break;
      const cg = arrayCollectionByDef.get(topEntry.def);
      if (activeIdx === undefined) {
        openArrayStack.pop();
        if (cg) {
          const prevArr = visitedArraySlots.get(topEntry.def) ?? 0;
          if (!verifyArraySlotsRange(cg, prevArr, cg.expected.length)) {
            return false;
          }
          if (cg.expected.length > prevArr) {
            visitedArraySlots.set(topEntry.def, cg.expected.length);
          }
          completedArrayDefs.add(topEntry.def);
        }
      } else {
        if (cg) {
          const prevArr = visitedArraySlots.get(topEntry.def) ?? 0;
          const finishedEnd = Math.min(topEntry.activeIndex + 1, cg.expected.length);
          if (finishedEnd > prevArr) {
            if (!verifyArraySlotsRange(cg, prevArr, finishedEnd)) {
              return false;
            }
            visitedArraySlots.set(topEntry.def, finishedEnd);
          }
        }
        topEntry.activeIndex = activeIdx;
        break;
      }
    }
    while (openObjectStack.length > 0) {
      const top = openObjectStack[openObjectStack.length - 1];
      if (activeDefs.has(top)) break;
      openObjectStack.pop();
      const fields = guardExpectedFieldsMap.get(top);
      const liveParent = liveRawShapes.get(top);
      if (fields && liveParent) {
        const prev = visitedFieldCounts.get(top) ?? 0;
        for (let k = prev; k < fields.length; k += 1) {
          const trailing = fields[k];
          if (!trailing || !doesObjectSlotMatch(liveParent, trailing[0], trailing[1])) {
            return false;
          }
        }
        if (!visitedFieldCounts.has(top) || fields.length > prev) {
          visitedFieldCounts.set(top, fields.length);
        }
      }
    }
    return true;
  };

  for (let i = 0; i < objectGuards.length; i += 1) {
    const guard = objectGuards[i];
    if (!guard) return false;
    // Detect direct replacement of `def.shape = () => ...` (e.g. mutated ZodObject definitions).
    if (!isRecord(guard.def) || guard.def.shape !== guard.shapeFn) {
      return false;
    }
    // Verify and mark any scalar-only (or already-completed) unions/tuples that finished
    // before this guard BEFORE `finalizeExitedObjects()` marks enclosing trailing scalar
    // fields visited, so an earlier getter mutating a collection before a trailing scalar
    // sibling never freezes that trailing scalar sibling as visited.
    if (!verifyCompletedCollectionsAt(i)) {
      return false;
    }
    // Mark trailing fields of any completed nested objects as visited (verifying each once,
    // strictly O(N)) before visiting subsequent sibling guards.
    if (
      (openObjectStack.length > 0 || openArrayStack.length > 0) &&
      !finalizeExitedObjects(guard.ancestorSlots)
    ) {
      return false;
    }
    // Check only the active slot at each enclosing ancestor level (O(depth) = O(1) per guard),
    // using this pass's `liveRawShapes` so fresh parent objects from `z.late.object()` are checked
    // against their current instance rather than a prior call's obsolete object.
    if (
      guard.ancestorSlots.length > 0 &&
      !validateAncestorSlots(guard.ancestorSlots, liveRawShapes)
    ) {
      return false;
    }
    // Before advancing `visitedFieldCounts` to this child's index `idx`, verify any intervening
    // scalar/non-object fields `[prev .. idx - 1]` on each enclosing parent. Each field is checked
    // at most once across the entire pass (strictly O(N) total) so an earlier sibling mutating an
    // intervening field is caught before that intervening field is wrongly marked visited.
    for (let s = 0; s < guard.ancestorSlots.length; s += 1) {
      const slot = guard.ancestorSlots[s];
      if (slot && slot.kind === 'object') {
        const idxMap = guardFieldIndex.get(slot.def);
        const idx = idxMap?.get(slot.key);
        if (idx !== undefined) {
          const prev = visitedFieldCounts.get(slot.def) ?? 0;
          if (idx > prev) {
            const parentLive = liveRawShapes.get(slot.def) ?? slot.ref;
            const parentFields = guardExpectedFieldsMap.get(slot.def);
            if (parentFields) {
              for (let k = prev; k < idx; k += 1) {
                const intervening = parentFields[k];
                if (
                  !intervening ||
                  !doesObjectSlotMatch(parentLive, intervening[0], intervening[1])
                ) {
                  return false;
                }
              }
            }
          }
          const visited = idx + 1;
          if (visited > prev) visitedFieldCounts.set(slot.def, visited);
        }
      } else if (slot && slot.kind === 'array') {
        // Also verify any intervening union/tuple slots `[prevArr .. slot.index - 1]` once
        // each (strictly O(N) total) so an earlier member replacing a non-object slot with a
        // late object that detaches `slot.index` invalidates before `slot.index` runs.
        // Advance `visitedArraySlots` only to `slot.index` here; `slot.index + 1` is recorded
        // only after this member finishes cleanly (in `finalizeExitedObjects`), matching the
        // cold path when a member replaces its own slot.
        const prevArr = visitedArraySlots.get(slot.def) ?? 0;
        if (slot.index > prevArr) {
          const cg = arrayCollectionByDef.get(slot.def);
          if (cg && !verifyArraySlotsRange(cg, prevArr, slot.index)) {
            return false;
          }
          visitedArraySlots.set(slot.def, slot.index);
        }
        const existingOpen = openArrayStack.find((e) => e.def === slot.def);
        if (existingOpen) {
          existingOpen.activeIndex = slot.index;
        } else {
          openArrayStack.push({ def: slot.def, activeIndex: slot.index });
          if (!visitedArraySlots.has(slot.def)) {
            visitedArraySlots.set(slot.def, slot.index);
          }
        }
      }
    }
    const snap = invokeShapeFnTracked(guard.shapeFn, shapeFnTracker);
    if (snap.rawShape !== null) {
      liveRawShapes.set(guard.def, snap.rawShape);
    }
    prefetchedShapes.set(guard.def, snap);
    if (snap.expectedFields !== null) {
      const idxMap = new Map<string, number>();
      for (let f = 0; f < snap.expectedFields.length; f += 1) {
        const pair = snap.expectedFields[f];
        if (pair) idxMap.set(pair[0], f);
      }
      guardFieldIndex.set(guard.def, idxMap);
      guardExpectedFieldsMap.set(guard.def, snap.expectedFields);
    }
    if (snap.expectedFields === null || !doFieldsMatch(snap.expectedFields, guard.expectedFields)) {
      return false;
    }
    openObjectStack.push(guard.def);
  }
  // Check trailing scalar-only collections BEFORE `finalizeExitedObjects()` marks trailing
  // scalar fields on enclosing objects visited (Opus R20).
  if (!verifyCompletedCollectionsAt(objectGuards.length)) {
    return false;
  }
  if (
    (openObjectStack.length > 0 || openArrayStack.length > 0) &&
    !finalizeExitedObjects(EMPTY_ANCESTOR_SLOTS)
  ) {
    return false;
  }
  // Re-verify all collections and parent object shapes once at the end so any later getter
  // that mutated an earlier sibling/enum/union triggers invalidation before returning cached output.
  if (hasCollections && !validateCollectionGuards(collectionGuards)) {
    return false;
  }
  for (let i = 0; i < objectGuards.length; i += 1) {
    const guard = objectGuards[i];
    if (!guard || !guard.hasObjectChildren) continue;
    const liveParent = liveRawShapes.get(guard.def) ?? guard.rawShape;
    const finalSnap = createObjectShapeSnapshot(liveParent);
    if (
      finalSnap.expectedFields === null ||
      !doFieldsMatch(finalSnap.expectedFields, guard.expectedFields)
    ) {
      return false;
    }
  }
  return true;
}

function snapshotObjectShape(
  def: unknown,
  shapeFn: () => unknown,
  prefetchedShapes: ReadonlyMap<unknown, ObjectShapeSnapshot>,
  shapeFnTracker: SharedShapeFnTracker,
): ObjectShapeSnapshot {
  const prefetched = prefetchedShapes.get(def);
  if (prefetched !== undefined) {
    return prefetched;
  }
  return invokeShapeFnTracked(shapeFn, shapeFnTracker);
}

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
    nodeTypes.isProxy(arr) ||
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

function doesCollectionGuardMatch(guard: CollectionGuard): boolean {
  if (!isRecord(guard.def) || guard.def[guard.prop] !== guard.ref) return false;
  if (guard.kind === 'array') {
    return doesArrayMatchGuard(guard.ref, guard.expected);
  }
  return doesRecordMatchGuard(guard.ref, guard.expected);
}

function validateCollectionGuards(collectionGuards: readonly CollectionGuard[]): boolean {
  for (let i = 0; i < collectionGuards.length; i += 1) {
    const guard = collectionGuards[i];
    if (!guard || !doesCollectionGuardMatch(guard)) return false;
  }
  return true;
}

interface SeenSchemaCounts {
  readonly cols: Map<CollectionGuard, number>;
  readonly objs: Map<ObjectShapeGuard, number>;
}

function inspectSchemaForCache(
  schema: unknown,
  objectGuards: ObjectShapeGuard[],
  collectionGuards: CollectionGuard[],
  snapshottedShapes: Map<unknown, ObjectShapeSnapshot>,
  prefetchedShapes: ReadonlyMap<unknown, ObjectShapeSnapshot>,
  visitedFieldCounts: Map<unknown, number>,
  visitedArraySlots: Map<unknown, number>,
  completedArrayDefs: Set<unknown>,
  preMutationOccurrences: Map<unknown, number>,
  preMutationObjectOccurrences: Map<unknown, number>,
  shapeFnTracker: SharedShapeFnTracker,
  seenSchemas = new Map<unknown, SeenSchemaCounts>(),
  visiting = new Set<unknown>(),
  activeSlotStack: AncestorSlotGuard[] = [],
): boolean {
  if (typeof schema !== 'object' || schema === null) return true;
  if (visiting.has(schema)) return true;
  const cachedInfo = seenSchemas.get(schema);
  if (cachedInfo !== undefined) {
    // Re-visiting a previously inspected schema (DAG reuse): record every still-unmutated
    // nested collection/object occurrence (preserving exact multiplicity) so hybrid snapshots
    // remain active for all occurrences preceding a mutating sibling and stop before
    // occurrences following it.
    for (const [cg, count] of cachedInfo.cols) {
      if (!doesCollectionGuardMatch(cg)) {
        return false;
      }
      for (let m = 0; m < count; m += 1) {
        cg.occurrenceGuardIndices?.push(objectGuards.length);
      }
      preMutationOccurrences.set(cg.def, (preMutationOccurrences.get(cg.def) ?? 0) + count);
    }
    for (const [og, count] of cachedInfo.objs) {
      if (!doesObjectGuardMatchLive(og)) {
        return false;
      }
      for (let m = 0; m < count; m += 1) {
        og.occurrenceGuardIndices?.push(objectGuards.length);
      }
      preMutationObjectOccurrences.set(
        og.def,
        (preMutationObjectOccurrences.get(og.def) ?? 0) + count,
      );
    }
    return true;
  }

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

  visiting.add(schema);
  const ownColCounts = new Map<CollectionGuard, number>();
  const ownObjCounts = new Map<ObjectShapeGuard, number>();
  const childInspect = (child: unknown): boolean => {
    const ok = inspectSchemaForCache(
      child,
      objectGuards,
      collectionGuards,
      snapshottedShapes,
      prefetchedShapes,
      visitedFieldCounts,
      visitedArraySlots,
      completedArrayDefs,
      preMutationOccurrences,
      preMutationObjectOccurrences,
      shapeFnTracker,
      seenSchemas,
      visiting,
      activeSlotStack,
    );
    if (ok && typeof child === 'object' && child !== null) {
      const childInfo = seenSchemas.get(child);
      if (childInfo) {
        for (const [cg, count] of childInfo.cols) {
          ownColCounts.set(cg, (ownColCounts.get(cg) ?? 0) + count);
        }
        for (const [og, count] of childInfo.objs) {
          ownObjCounts.set(og, (ownObjCounts.get(og) ?? 0) + count);
        }
      }
    }
    return ok;
  };

  let resultOk = true;
  try {
    switch (typeName) {
      case 'ZodObject': {
        if (typeof def.shape !== 'function') {
          resultOk = false;
          break;
        }
        const shapeFn = def.shape as () => unknown;
        const snap = snapshotObjectShape(def, shapeFn, prefetchedShapes, shapeFnTracker);
        snapshottedShapes.set(def, snap);
        const { rawShape, expectedFields } = snap;
        if (expectedFields === null || rawShape === null || snap.liveHybridShape !== undefined) {
          resultOk = false;
          break;
        }

        // Immediately check ancestor slots before inspecting even the first field, so a
        // `z.late.object()` that detaches itself from its enclosing union/tuple/parent never
        // invokes a detached child getter on cold or invalidated caches.
        if (activeSlotStack.length > 0 && !validateAncestorSlots(activeSlotStack)) {
          resultOk = false;
          break;
        }

        const guardEntry: ObjectShapeGuard = {
          def,
          shapeFn,
          rawShape,
          expectedFields,
          ancestorSlots: activeSlotStack.length > 0 ? [...activeSlotStack] : EMPTY_ANCESTOR_SLOTS,
          hasObjectChildren: false,
          occurrenceGuardIndices: [],
        };
        const guardStartCount = objectGuards.length + 1;
        objectGuards.push(guardEntry);

        for (let i = 0; i < expectedFields.length; i += 1) {
          const field = expectedFields[i];
          if (!field) {
            resultOk = false;
            break;
          }
          if (i > 0) {
            if (activeSlotStack.length > 0 && !validateAncestorSlots(activeSlotStack)) {
              resultOk = false;
              break;
            }
            if (!doesObjectSlotMatch(rawShape, field[0], field[1])) {
              resultOk = false;
              break;
            }
          }
          const prevVisited = visitedFieldCounts.get(def) ?? 0;
          const originalIndex = snap.originalKeys ? snap.originalKeys.indexOf(field[0]) : i;
          if (originalIndex + 1 > prevVisited) {
            visitedFieldCounts.set(def, originalIndex + 1);
          }
          const fieldSlot: AncestorSlotGuard = {
            kind: 'object',
            def,
            ref: rawShape,
            key: field[0],
            expected: field[1],
          };
          activeSlotStack.push(fieldSlot);
          let ok: boolean;
          try {
            ok = childInspect(field[1]);
          } finally {
            activeSlotStack.pop();
          }
          if (!ok) {
            resultOk = false;
            break;
          }
        }
        if (!resultOk) break;
        if (!visitedFieldCounts.has(def)) {
          visitedFieldCounts.set(def, expectedFields.length);
        }
        if (activeSlotStack.length > 0 && !validateAncestorSlots(activeSlotStack)) {
          resultOk = false;
          break;
        }
        resultOk = childInspect(def.catchall);
        if (objectGuards.length > guardStartCount) {
          guardEntry.hasObjectChildren = true;
        }
        if (resultOk) {
          guardEntry.occurrenceGuardIndices?.push(objectGuards.length);
          preMutationObjectOccurrences.set(def, (preMutationObjectOccurrences.get(def) ?? 0) + 1);
          ownObjCounts.set(guardEntry, (ownObjCounts.get(guardEntry) ?? 0) + 1);
        }
        break;
      }
      case 'ZodEnum': {
        const expected = snapshotPlainArray(def.values);
        if (expected === null) {
          resultOk = false;
          break;
        }
        const enumGuard: Extract<CollectionGuard, { kind: 'array' }> = {
          kind: 'array',
          def,
          prop: 'values',
          ref: def.values as unknown[],
          expected,
          completedAtGuardIndex: objectGuards.length,
          occurrenceGuardIndices: [objectGuards.length],
        };
        collectionGuards.push(enumGuard);
        preMutationOccurrences.set(def, (preMutationOccurrences.get(def) ?? 0) + 1);
        ownColCounts.set(enumGuard, (ownColCounts.get(enumGuard) ?? 0) + 1);
        break;
      }
      case 'ZodNativeEnum': {
        const expected = snapshotPlainRecord(def.values);
        if (expected === null) {
          resultOk = false;
          break;
        }
        const nativeEnumGuard: Extract<CollectionGuard, { kind: 'record' }> = {
          kind: 'record',
          def,
          prop: 'values',
          ref: def.values as Record<string, unknown>,
          expected,
          completedAtGuardIndex: objectGuards.length,
          occurrenceGuardIndices: [objectGuards.length],
        };
        collectionGuards.push(nativeEnumGuard);
        preMutationOccurrences.set(def, (preMutationOccurrences.get(def) ?? 0) + 1);
        ownColCounts.set(nativeEnumGuard, (ownColCounts.get(nativeEnumGuard) ?? 0) + 1);
        break;
      }
      case 'ZodArray':
      case 'ZodBranded':
      case 'ZodPromise':
        resultOk = childInspect(def.type);
        break;
      case 'ZodOptional':
      case 'ZodNullable':
      case 'ZodReadonly':
        resultOk = childInspect(def.innerType);
        break;
      case 'ZodTuple': {
        const items = def.items as unknown[];
        const expectedItems = snapshotPlainArray(items);
        if (expectedItems === null) {
          resultOk = false;
          break;
        }
        const tupleGuard: Extract<CollectionGuard, { kind: 'array' }> = {
          kind: 'array',
          def,
          prop: 'items',
          ref: items,
          expected: expectedItems,
          completedAtGuardIndex: -1,
          occurrenceGuardIndices: [],
        };
        collectionGuards.push(tupleGuard);
        for (let i = 0; i < expectedItems.length; i += 1) {
          if (i > 0) {
            if (activeSlotStack.length > 0 && !validateAncestorSlots(activeSlotStack)) {
              resultOk = false;
              break;
            }
            if (!doesArraySlotMatch(items, i, expectedItems[i])) {
              resultOk = false;
              break;
            }
          }
          activeSlotStack.push({
            kind: 'array',
            def,
            prop: 'items',
            ref: items,
            index: i,
            expected: expectedItems[i],
          });
          // Record entry into slot `i` (with count `i`, not `i + 1`) BEFORE recursing so if
          // `childInspect` exits early (e.g., `.default()` alongside `.push()`), the pre-append
          // length cap stays active while self-slot replacement at `i` still reads live.
          if (!visitedArraySlots.has(def)) visitedArraySlots.set(def, i);
          let ok: boolean;
          try {
            ok = childInspect(expectedItems[i]);
          } finally {
            activeSlotStack.pop();
          }
          if (!ok) {
            resultOk = false;
            break;
          }
          const prevArr = visitedArraySlots.get(def) ?? 0;
          if (i + 1 > prevArr) visitedArraySlots.set(def, i + 1);
        }
        if (!resultOk) break;
        tupleGuard.completedAtGuardIndex = objectGuards.length;
        tupleGuard.occurrenceGuardIndices?.push(objectGuards.length);
        preMutationOccurrences.set(def, (preMutationOccurrences.get(def) ?? 0) + 1);
        ownColCounts.set(tupleGuard, (ownColCounts.get(tupleGuard) ?? 0) + 1);
        completedArrayDefs.add(def);
        if (activeSlotStack.length > 0 && !validateAncestorSlots(activeSlotStack)) {
          resultOk = false;
          break;
        }
        resultOk = childInspect(def.rest);
        break;
      }
      case 'ZodUnion':
      case 'ZodDiscriminatedUnion': {
        const options = def.options as unknown[];
        const expectedOptions = snapshotPlainArray(options);
        if (expectedOptions === null) {
          resultOk = false;
          break;
        }
        const unionGuard: Extract<CollectionGuard, { kind: 'array' }> = {
          kind: 'array',
          def,
          prop: 'options',
          ref: options,
          expected: expectedOptions,
          completedAtGuardIndex: -1,
          occurrenceGuardIndices: [],
        };
        collectionGuards.push(unionGuard);
        for (let i = 0; i < expectedOptions.length; i += 1) {
          if (i > 0) {
            if (activeSlotStack.length > 0 && !validateAncestorSlots(activeSlotStack)) {
              resultOk = false;
              break;
            }
            if (!doesArraySlotMatch(options, i, expectedOptions[i])) {
              resultOk = false;
              break;
            }
          }
          activeSlotStack.push({
            kind: 'array',
            def,
            prop: 'options',
            ref: options,
            index: i,
            expected: expectedOptions[i],
          });
          if (!visitedArraySlots.has(def)) visitedArraySlots.set(def, i);
          let ok: boolean;
          try {
            ok = childInspect(expectedOptions[i]);
          } finally {
            activeSlotStack.pop();
          }
          if (!ok) {
            resultOk = false;
            break;
          }
          const prevArr = visitedArraySlots.get(def) ?? 0;
          if (i + 1 > prevArr) visitedArraySlots.set(def, i + 1);
        }
        if (!resultOk) break;
        unionGuard.completedAtGuardIndex = objectGuards.length;
        unionGuard.occurrenceGuardIndices?.push(objectGuards.length);
        preMutationOccurrences.set(def, (preMutationOccurrences.get(def) ?? 0) + 1);
        ownColCounts.set(unionGuard, (ownColCounts.get(unionGuard) ?? 0) + 1);
        completedArrayDefs.add(def);
        break;
      }
      case 'ZodIntersection':
        resultOk = childInspect(def.left) && childInspect(def.right);
        break;
      case 'ZodRecord':
      case 'ZodMap':
        resultOk = childInspect(def.keyType) && childInspect(def.valueType);
        break;
      case 'ZodSet':
        resultOk = childInspect(def.valueType);
        break;
      case 'ZodPipeline':
        resultOk = childInspect(def.in) && childInspect(def.out);
        break;
      case 'ZodFunction':
        // `zod-to-json-schema` ignores `ZodFunction` completely without traversing `args` or
        // `returns`, so inspection must not evaluate lazy/late schemas nested inside them.
        resultOk = true;
        break;
      default:
        resultOk = true;
        break;
    }
  } finally {
    visiting.delete(schema);
  }
  if (resultOk) {
    // Store all collection & object guards directly owned or transitively referenced by
    // `schema`, preserving exact occurrence multiplicity so nested DAG reuse replays accurately.
    seenSchemas.set(schema, { cols: ownColCounts, objs: ownObjCounts });
  }
  return resultOk;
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
  const visitedFieldCounts = new Map<unknown, number>();
  const visitedArraySlots = new Map<unknown, number>();
  const completedArrayDefs = new Set<unknown>();
  const preMutationOccurrences = new Map<unknown, number>();
  const preMutationObjectOccurrences = new Map<unknown, number>();
  const shapeFnTracker: SharedShapeFnTracker = {
    rawsByFn: new Map(),
    lastFieldsByRaw: new Map(),
    mutated: new Set(),
    externalChangesByRaw: new Map(),
  };
  const arrayGuardByDef = new Map<unknown, Extract<CollectionGuard, { kind: 'array' }>>();
  const enumGuardByDef = new Map<unknown, CollectionGuard>();
  let warmHadMutation = false;
  const cached = cache.get(zodSchema);
  if (cached) {
    // Revalidate collection guards at boundaries and O(1) active ancestor slots before
    // each object shape getter so neither external mutations nor an earlier `z.late.object()`
    // getter can invoke a removed union/tuple/object getter or return stale output.
    if (
      validateObjectGuards(
        cached.objectGuards,
        cached.collectionGuards,
        prefetchedShapes,
        visitedFieldCounts,
        visitedArraySlots,
        completedArrayDefs,
        preMutationOccurrences,
        preMutationObjectOccurrences,
        shapeFnTracker,
      )
    ) {
      return cached.result;
    }
    cache.delete(zodSchema);
    for (let c = 0; c < cached.collectionGuards.length; c += 1) {
      const cg = cached.collectionGuards[c];
      if (!cg) continue;
      if (cg.kind === 'array' && (cg.prop === 'options' || cg.prop === 'items')) {
        arrayGuardByDef.set(cg.def, cg);
      } else if (cg.prop === 'values') {
        enumGuardByDef.set(cg.def, cg);
      }
    }
    // Any prefetched parent whose live `rawShape` was mutated by a child getter during
    // warm validation must reflect its current live fields (preserving already-visited
    // earlier fields, without re-invoking `shapeFn()`).
    const warmShared = collectSharedRawShapes(prefetchedShapes).shared;
    for (const m of shapeFnTracker.mutated) {
      if (isActiveScratchpadShape(m, shapeFnTracker)) warmShared.add(m);
    }
    warmHadMutation =
      refreshMutatedSnapshots(prefetchedShapes, warmShared, visitedFieldCounts) ||
      ((visitedArraySlots.size > 0 ||
        completedArrayDefs.size > 0 ||
        preMutationOccurrences.size > 0) &&
        !validateCollectionGuards(cached.collectionGuards));
  }

  const objectGuards: ObjectShapeGuard[] = [];
  const collectionGuards: CollectionGuard[] = [];
  const snapshottedShapes = new Map<unknown, ObjectShapeSnapshot>();
  // When warm validation already observed a mutation, skip speculative cache inspection so
  // `zodToJsonSchema` evaluates remaining unvisited fields in exact original left-to-right
  // order via `liveHybridShape` without invoking detached or out-of-order sibling getters.
  // When warm validation failed WITHOUT mutating collections (e.g. an unrelated late object
  // changed shape), clear warm occurrence/slot counts before fresh inspection so pre-mutation
  // occurrences are never double-counted into post-mutation fields.
  let isCacheable = false;
  if (!warmHadMutation) {
    preMutationOccurrences.clear();
    preMutationObjectOccurrences.clear();
    visitedArraySlots.clear();
    completedArrayDefs.clear();
    isCacheable = inspectSchemaForCache(
      zodSchema,
      objectGuards,
      collectionGuards,
      snapshottedShapes,
      prefetchedShapes,
      visitedFieldCounts,
      visitedArraySlots,
      completedArrayDefs,
      preMutationOccurrences,
      preMutationObjectOccurrences,
      shapeFnTracker,
    );
  }
  for (let c = 0; c < collectionGuards.length; c += 1) {
    const cg = collectionGuards[c];
    if (!cg) continue;
    if (cg.kind === 'array' && (cg.prop === 'options' || cg.prop === 'items')) {
      arrayGuardByDef.set(cg.def, cg);
    } else if (cg.prop === 'values') {
      enumGuardByDef.set(cg.def, cg);
    }
  }
  const { owners: rawShapeOwners, shared: sharedRawShapes } = collectSharedRawShapes(
    prefetchedShapes,
    snapshottedShapes,
  );
  for (const m of shapeFnTracker.mutated) {
    if (isActiveScratchpadShape(m, shapeFnTracker)) sharedRawShapes.add(m);
  }
  // Check whether any inspected parent shape was mutated by a descendant getter during
  // inspection (e.g. a later `z.late.object()` modifying an earlier field on its parent).
  const inspectionMutated = refreshMutatedSnapshots(
    snapshottedShapes,
    sharedRawShapes,
    visitedFieldCounts,
  );
  const prefetchMutated = !warmHadMutation
    ? refreshMutatedSnapshots(prefetchedShapes, sharedRawShapes, visitedFieldCounts)
    : false;
  const collectionMutated = !validateCollectionGuards(collectionGuards);
  if (warmHadMutation || inspectionMutated || prefetchMutated || collectionMutated) {
    isCacheable = false;
  }

  const buildHybridCollectionArray = (
    def: Record<string, unknown>,
    arrGuard: Extract<CollectionGuard, { kind: 'array' }>,
  ): unknown[] | null => {
    if (arrGuard.prop !== 'options' && arrGuard.prop !== 'items') return null;
    const hasVisited = visitedArraySlots.has(def);
    const visitedCount = visitedArraySlots.get(def) ?? 0;
    const isCompleted = completedArrayDefs.has(def);
    if (!hasVisited && !isCompleted) return null;
    const liveArr = Array.isArray(def[arrGuard.prop])
      ? (def[arrGuard.prop] as unknown[])
      : arrGuard.ref;
    const limit = Math.min(visitedCount, arrGuard.expected.length);
    const effectiveLen = isCompleted ? limit : arrGuard.expected.length;
    let earlierChanged =
      def[arrGuard.prop] !== arrGuard.ref || liveArr.length !== arrGuard.expected.length;
    if (!earlierChanged) {
      for (let k = 0; k < limit; k += 1) {
        if (!doesArraySlotMatch(liveArr, k, arrGuard.expected[k])) {
          earlierChanged = true;
          break;
        }
      }
    }
    if (!earlierChanged) return null;
    // Serve already-visited slots [0 .. limit - 1] from the pre-mutation snapshot
    // without invoking any replacement accessors. Cap `length` to `effectiveLen`
    // (the original `Array.prototype.map` entry length, or `limit` when completed) so
    // elements pushed mid-conversion never execute prematurely.
    return new Proxy([] as unknown[], {
      get(target, prop, receiver) {
        if (typeof prop === 'string') {
          const idx = Number(prop);
          if (Number.isInteger(idx) && idx >= 0 && String(idx) === prop) {
            if (idx < limit) return arrGuard.expected[idx];
            if (idx >= effectiveLen) return undefined;
            return Reflect.get(liveArr, prop, liveArr);
          }
        }
        if (prop === 'length') {
          return effectiveLen;
        }
        return Reflect.get(target, prop, receiver);
      },
      set(_target, prop, value) {
        return Reflect.set(liveArr, prop, value, liveArr);
      },
      deleteProperty(_target, prop) {
        return Reflect.deleteProperty(liveArr, prop);
      },
      defineProperty(_target, prop, attributes) {
        return Reflect.defineProperty(liveArr, prop, attributes);
      },
      has(target, prop) {
        if (typeof prop === 'string') {
          const idx = Number(prop);
          if (Number.isInteger(idx) && idx >= 0 && String(idx) === prop) {
            if (idx < limit) return true;
            if (idx >= effectiveLen) return false;
            return Reflect.has(liveArr, prop);
          }
        }
        return Reflect.has(target, prop);
      },
      getOwnPropertyDescriptor(target, prop) {
        if (typeof prop === 'string') {
          const idx = Number(prop);
          if (Number.isInteger(idx) && idx >= 0 && String(idx) === prop) {
            if (idx < limit) {
              return {
                configurable: true,
                enumerable: true,
                writable: true,
                value: arrGuard.expected[idx],
              };
            }
            if (idx >= effectiveLen) return undefined;
            const desc = Reflect.getOwnPropertyDescriptor(liveArr, prop);
            return desc ? { ...desc, configurable: true } : undefined;
          }
        }
        return Reflect.getOwnPropertyDescriptor(target, prop);
      },
    });
  };

  // Build hybrid views strictly locally for conversion and `isOptional()` checks without
  // mutating any application-owned `_def` objects (so frozen definitions work identically
  // and `z.lazy()` callbacks inspecting `union.options`/`tuple.items` always see live arrays).
  const hybridArrayByDef = new Map<unknown, unknown[]>();
  const remainingHybridUses = new Map<unknown, number>();
  if (!isCacheable && (visitedArraySlots.size > 0 || completedArrayDefs.size > 0)) {
    for (const [defObj, arrGuard] of arrayGuardByDef) {
      if (!isRecord(defObj)) continue;
      const hybrid = buildHybridCollectionArray(defObj, arrGuard);
      if (hybrid) {
        hybridArrayByDef.set(defObj, hybrid);
        const count = Math.max(1, preMutationOccurrences.get(defObj) ?? 0);
        remainingHybridUses.set(defObj, count);
      }
    }
  }
  const hybridEnumByDef = new Map<unknown, CollectionGuard>();
  const remainingEnumUses = new Map<unknown, number>();
  if (!isCacheable && preMutationOccurrences.size > 0) {
    for (const [defObj, enumGuard] of enumGuardByDef) {
      const occ = preMutationOccurrences.get(defObj) ?? 0;
      if (occ > 0 && !doesCollectionGuardMatch(enumGuard)) {
        hybridEnumByDef.set(defObj, enumGuard);
        remainingEnumUses.set(defObj, occ);
      }
    }
  }
  const remainingObjectHybridUses = new Map<unknown, number>();
  if (!isCacheable) {
    for (const [defObj, snap] of snapshottedShapes) {
      if (snap.liveHybridShape !== undefined) {
        remainingObjectHybridUses.set(
          defObj,
          Math.max(1, preMutationObjectOccurrences.get(defObj) ?? 0),
        );
      }
    }
    for (const [defObj, snap] of prefetchedShapes) {
      if (snap.liveHybridShape !== undefined && !remainingObjectHybridUses.has(defObj)) {
        remainingObjectHybridUses.set(
          defObj,
          Math.max(1, preMutationObjectOccurrences.get(defObj) ?? 0),
        );
      }
    }
  }

  const shadowSchemaForOptional = (
    schemaObj: unknown,
    memo = new Map<unknown, unknown>(),
  ): unknown => {
    if ((hybridArrayByDef.size === 0 && hybridEnumByDef.size === 0) || !isRecord(schemaObj)) {
      return schemaObj;
    }
    if (memo.has(schemaObj)) return memo.get(schemaObj);
    const defObj = schemaObj._def;
    if (!isRecord(defObj)) return schemaObj;
    memo.set(schemaObj, schemaObj);
    const enumGuard = hybridEnumByDef.get(defObj);
    if (enumGuard) {
      const shadow = Object.create(Object.getPrototypeOf(schemaObj)) as Record<string, unknown>;
      shadow._def = {
        ...defObj,
        values:
          enumGuard.kind === 'array'
            ? [...enumGuard.expected]
            : Object.fromEntries(enumGuard.expected),
      };
      memo.set(schemaObj, shadow);
      return shadow;
    }
    const hybrid = hybridArrayByDef.get(defObj);
    const arrGuard = hybrid ? arrayGuardByDef.get(defObj) : undefined;
    const shadowMemberList = (list: unknown[]): unknown[] | null => {
      let changed = false;
      const mapped = new Array<unknown>(list.length);
      for (let idx = 0; idx < list.length; idx += 1) {
        // Inspect slots via descriptor so unrelated getter-backed tuples/unions are never
        // eagerly invoked during optionality shadowing.
        const desc = Object.getOwnPropertyDescriptor(list, idx);
        if (!desc) continue;
        if (desc.get !== undefined || desc.set !== undefined) {
          Object.defineProperty(mapped, idx, desc);
          continue;
        }
        const item = desc.value;
        const sItem = shadowSchemaForOptional(item, memo);
        if (sItem !== item) changed = true;
        mapped[idx] = sItem;
      }
      return changed ? mapped : null;
    };
    if (hybrid && arrGuard && (arrGuard.prop === 'options' || arrGuard.prop === 'items')) {
      const shadow = Object.create(Object.getPrototypeOf(schemaObj)) as Record<string, unknown>;
      // Wrap each visited element inside the hybrid array recursively too, so nested
      // mutated unions inside an outer mutated union also see their own shadows.
      const nestedHybrid = new Proxy([] as unknown[], {
        get(target, prop, receiver) {
          const v = Reflect.get(hybrid, prop, hybrid);
          if (typeof prop === 'string') {
            const idx = Number(prop);
            if (Number.isInteger(idx) && idx >= 0 && String(idx) === prop) {
              return shadowSchemaForOptional(v, memo);
            }
          }
          if (prop === 'length') return hybrid.length;
          return Reflect.get(target, prop, receiver);
        },
        has(_target, prop) {
          return Reflect.has(hybrid, prop);
        },
      });
      shadow._def = { ...defObj, [arrGuard.prop]: nestedHybrid };
      memo.set(schemaObj, shadow);
      return shadow;
    }
    let nextDef: Record<string, unknown> | null = null;
    const setField = (key: string, val: unknown): void => {
      if (nextDef === null) nextDef = { ...defObj };
      nextDef[key] = val;
    };
    if (Array.isArray(defObj.options)) {
      const mapped = shadowMemberList(defObj.options);
      if (mapped) setField('options', mapped);
    }
    if (Array.isArray(defObj.items)) {
      const mapped = shadowMemberList(defObj.items);
      if (mapped) setField('items', mapped);
    }
    for (const key of ['innerType', 'type', 'left', 'right', 'in', 'out', 'schema'] as const) {
      const child = defObj[key];
      if (isRecord(child)) {
        const sChild = shadowSchemaForOptional(child, memo);
        if (sChild !== child) setField(key, sChild);
      }
    }
    if (nextDef !== null) {
      const shadow = Object.create(Object.getPrototypeOf(schemaObj)) as Record<string, unknown>;
      shadow._def = nextDef;
      memo.set(schemaObj, shadow);
      return shadow;
    }
    return schemaObj;
  };

  const wrapShapeForHybridOptional = (shape: unknown): unknown => {
    if ((hybridArrayByDef.size === 0 && hybridEnumByDef.size === 0) || !isRecord(shape)) {
      return shape;
    }
    // Use a fresh null-prototype target so frozen parent shapes (`Object.freeze(shape)`)
    // never trip JavaScript Proxy invariants when returning shadowed field wrappers.
    return new Proxy(Object.create(null) as Record<string, unknown>, {
      ownKeys() {
        return Reflect.ownKeys(shape);
      },
      getOwnPropertyDescriptor(_target, prop) {
        const desc = Reflect.getOwnPropertyDescriptor(shape, prop);
        if (!desc) return undefined;
        return {
          enumerable: desc.enumerable,
          configurable: true,
          writable: true,
          value: desc.get !== undefined ? undefined : desc.value,
        };
      },
      has(_target, prop) {
        return Reflect.has(shape, prop);
      },
      get(_target, prop) {
        const val = Reflect.get(shape, prop, shape);
        if (
          (hybridArrayByDef.size === 0 && hybridEnumByDef.size === 0) ||
          !isRecord(val) ||
          !isRecord(val._def)
        ) {
          return val;
        }
        const optionalShadow = shadowSchemaForOptional(val);
        if (optionalShadow === val) return val;
        // Return a lightweight proxy whose `isOptional()` evaluates against the unmutated
        // hybrid shadow (working even when `val` and `val._def` are frozen), while leaving
        // `val._def` intact so `parseDef(val._def)` hits `override()` cleanly.
        return new Proxy(
          {},
          {
            get(_t, p) {
              if (p === 'isOptional') {
                return () => (optionalShadow as { isOptional: () => boolean }).isOptional();
              }
              const field = Reflect.get(val, p, val);
              return typeof field === 'function' ? field.bind(val) : field;
            },
          },
        );
      },
    });
  };

  /**
   * `zod-to-json-schema`'s `parseUnionDef` fast-paths all-`ZodEnum` unions by reading
   * `option._def.values` directly without invoking `parseDef` / `override`. When any member
   * of an all-`ZodEnum` union has a pending hybrid enum snapshot, return a shallow options
   * array with snapshotted `values` and consume one occurrence per shadowed member.
   */
  const shadowAllEnumUnionOptions = (options: unknown[]): unknown[] | null => {
    if (hybridEnumByDef.size === 0 || options.length === 0) return null;
    const rawOpts: unknown[] = new Array(options.length);
    let hasHybridEnum = false;
    for (let i = 0; i < options.length; i += 1) {
      const opt = options[i];
      if (!isRecord(opt) || !isRecord(opt._def) || opt._def.typeName !== 'ZodEnum') {
        return null;
      }
      rawOpts[i] = opt;
      if (hybridEnumByDef.has(opt._def)) {
        hasHybridEnum = true;
      }
    }
    if (!hasHybridEnum) return null;
    return rawOpts.map((opt) => {
      const optRec = opt as Record<string, unknown>;
      const optDef = optRec._def as Record<string, unknown>;
      const eg = hybridEnumByDef.get(optDef);
      if (!eg || eg.kind !== 'array') return opt;
      const left = (remainingEnumUses.get(optDef) ?? 1) - 1;
      if (left <= 0) {
        remainingEnumUses.delete(optDef);
        hybridEnumByDef.delete(optDef);
      } else {
        remainingEnumUses.set(optDef, left);
      }
      // Only expose `_def` (the sole property `parseUnionDef`'s all-enum fast path reads)
      // without spreading `optRec`, so unrelated enumerable getters on the enum instance never run.
      return {
        _def: { ...optDef, values: [...eg.expected] },
      };
    });
  };

  const raw = zodToJsonSchema(zodSchema, {
    $refStrategy: 'none',
    target: 'jsonSchema7',
    override(def, refs, seenItem, forceResolution) {
      // Preserve already-visited enum/native-enum/union/tuple members when a later getter
      // mutated an earlier slot or appended to a collection (matching origin/main order).
      if (!isCacheable && isRecord(def)) {
        const enumGuard = hybridEnumByDef.get(def);
        if (enumGuard) {
          const left = (remainingEnumUses.get(def) ?? 1) - 1;
          if (left <= 0) {
            remainingEnumUses.delete(def);
            hybridEnumByDef.delete(def);
          } else {
            remainingEnumUses.set(def, left);
          }
          const jsonSchema = (
            enumGuard.kind === 'array'
              ? parseEnumDef({
                  ...(def as unknown as Parameters<typeof parseEnumDef>[0]),
                  values: [...enumGuard.expected] as unknown as Parameters<
                    typeof parseEnumDef
                  >[0]['values'],
                })
              : parseNativeEnumDef({
                  ...(def as unknown as Parameters<typeof parseNativeEnumDef>[0]),
                  values: Object.fromEntries(enumGuard.expected) as Parameters<
                    typeof parseNativeEnumDef
                  >[0]['values'],
                })
          ) as JsonSchema7Type;
          if (def.description) {
            jsonSchema.description = def.description as string;
          }
          return jsonSchema;
        }
        const arrGuard = arrayGuardByDef.get(def);
        const hybridArr = hybridArrayByDef.get(def);
        if (arrGuard && hybridArr && (arrGuard.prop === 'options' || arrGuard.prop === 'items')) {
          if (
            seenItem &&
            !forceResolution &&
            seenItem.path.length < refs.currentPath.length &&
            seenItem.path.every((value, index) => refs.currentPath[index] === value)
          ) {
            return ignoreOverride;
          }
          // Consume one pre-mutation occurrence; delete the hybrid snapshot only once all
          // occurrences preceding the mutating sibling have been converted, so later
          // occurrences after the mutation read live members (matching origin/main).
          const left = (remainingHybridUses.get(def) ?? 1) - 1;
          if (left <= 0) {
            remainingHybridUses.delete(def);
            hybridArrayByDef.delete(def);
          } else {
            remainingHybridUses.set(def, left);
          }
          const newItem: Seen = { def, path: refs.currentPath, jsonSchema: undefined };
          refs.seen.set(def, newItem);
          const unionOpts =
            arrGuard.prop === 'options'
              ? (shadowAllEnumUnionOptions(hybridArr) ?? hybridArr)
              : hybridArr;
          const jsonSchema = (
            arrGuard.prop === 'items'
              ? parseTupleDef(
                  {
                    ...(def as unknown as Parameters<typeof parseTupleDef>[0]),
                    items: hybridArr as Parameters<typeof parseTupleDef>[0]['items'],
                  },
                  refs,
                )
              : parseUnionDef(
                  {
                    ...(def as unknown as Parameters<typeof parseUnionDef>[0]),
                    options: unionOpts as Parameters<typeof parseUnionDef>[0]['options'],
                  },
                  refs,
                )
          ) as JsonSchema7Type | undefined;
          if (jsonSchema && def.description) {
            jsonSchema.description = def.description as string;
          }
          newItem.jsonSchema = jsonSchema;
          return jsonSchema;
        }
        if (hybridEnumByDef.size > 0 && def.typeName === 'ZodUnion' && Array.isArray(def.options)) {
          const shadowedOpts = shadowAllEnumUnionOptions(def.options as unknown[]);
          if (shadowedOpts !== null) {
            if (
              seenItem &&
              !forceResolution &&
              seenItem.path.length < refs.currentPath.length &&
              seenItem.path.every((value, index) => refs.currentPath[index] === value)
            ) {
              return ignoreOverride;
            }
            const newItem: Seen = { def, path: refs.currentPath, jsonSchema: undefined };
            refs.seen.set(def, newItem);
            const jsonSchema = parseUnionDef(
              {
                ...(def as unknown as Parameters<typeof parseUnionDef>[0]),
                options: shadowedOpts as Parameters<typeof parseUnionDef>[0]['options'],
              },
              refs,
            ) as JsonSchema7Type | undefined;
            if (jsonSchema && def.description) {
              jsonSchema.description = def.description as string;
            }
            newItem.jsonSchema = jsonSchema;
            return jsonSchema;
          }
        }
      }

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
      let snap: ObjectShapeSnapshot | undefined;
      if (hasSnapshot) {
        snap = snapshottedShapes.get(def);
      } else if (objectShapeFn !== null) {
        snap = snapshotObjectShape(def, objectShapeFn, prefetchedShapes, shapeFnTracker);
        snapshottedShapes.set(def, snap);
        if (snap.rawShape !== null) {
          if (isActiveScratchpadShape(snap.rawShape, shapeFnTracker)) {
            sharedRawShapes.add(snap.rawShape);
          }
          const existingOwner = rawShapeOwners.get(snap.rawShape);
          if (existingOwner === undefined) {
            rawShapeOwners.set(snap.rawShape, { def, snap });
          } else if (
            existingOwner.def !== def &&
            (!isRecord(existingOwner.def) ||
              !isRecord(def) ||
              existingOwner.def.shape !== def.shape) &&
            (existingOwner.snap.expectedFields === null ||
              snap.expectedFields === null ||
              !doFieldsMatch(existingOwner.snap.expectedFields, snap.expectedFields))
          ) {
            sharedRawShapes.add(snap.rawShape);
          }
        }
      }
      // Re-check scratchpad status live in case an external sibling mutator modified
      // `snap.rawShape` during conversion after `sharedRawShapes` was initially populated.
      if (
        snap &&
        snap.rawShape !== null &&
        shapeFnTracker.mutated.has(snap.rawShape) &&
        !isActiveScratchpadShape(snap.rawShape, shapeFnTracker)
      ) {
        sharedRawShapes.delete(snap.rawShape);
      }
      // On uncacheable schemas, pass `liveHybridShape` for pre-mutation occurrences (so
      // earlier visited fields keep their pre-mutation values while later occurrences of the
      // same object after the mutating sibling read live `rawShape`), or live `rawShape` when
      // not shared across distinct objects. When a shared mutating scratchpad also received
      // external sibling mutations (e.g. `m` adding `p.w`), preserve this definition's own
      // snapshot fields while merging ONLY the independent external sibling delta.
      let baseShapeForConvert = snap?.snapshot;
      if (!isCacheable && snap && snap.rawShape !== null) {
        if (shapeFnTracker.mutated.has(snap.rawShape)) {
          if (hasLiveExternalDelta(snap.rawShape, shapeFnTracker)) {
            const left = remainingObjectHybridUses.get(def) ?? 0;
            if (left > 0) {
              remainingObjectHybridUses.set(def, left - 1);
              baseShapeForConvert = snap.snapshot;
            } else {
              baseShapeForConvert = buildScratchpadWithExternalChanges(
                snap.snapshot,
                snap.rawShape,
                shapeFnTracker,
              );
            }
          }
        } else if (!sharedRawShapes.has(snap.rawShape)) {
          if (snap.liveHybridShape !== undefined) {
            const left = remainingObjectHybridUses.get(def) ?? 0;
            if (left > 0) {
              remainingObjectHybridUses.set(def, left - 1);
              baseShapeForConvert = snap.liveHybridShape;
            } else {
              baseShapeForConvert = snap.rawShape;
            }
          } else {
            baseShapeForConvert = snap.rawShape;
          }
        }
      }
      const shapeForConvert =
        !isCacheable && (hybridArrayByDef.size > 0 || hybridEnumByDef.size > 0)
          ? wrapShapeForHybridOptional(baseShapeForConvert)
          : baseShapeForConvert;
      const newItem: Seen = { def, path: refs.currentPath, jsonSchema: undefined };
      refs.seen.set(def, newItem);
      const overriddenDef = {
        ...(def as Parameters<typeof parseObjectDef>[0]),
        shape: (() => shapeForConvert) as Parameters<typeof parseObjectDef>[0]['shape'],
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
  // Conversion reads live collections, so skip caching if a shape getter changed a collection
  // or mutated an ancestor object shape after its guard was captured.
  const ancestorShapesStable = (): boolean => {
    for (let i = 0; i < objectGuards.length; i += 1) {
      const guard = objectGuards[i];
      if (!guard || !guard.hasObjectChildren) continue;
      const cur = createObjectShapeSnapshot(guard.rawShape);
      if (cur.expectedFields === null || !doFieldsMatch(cur.expectedFields, guard.expectedFields)) {
        return false;
      }
    }
    return true;
  };
  if (
    !isCacheable ||
    state.hasDefault ||
    !validateCollectionGuards(collectionGuards) ||
    !ancestorShapesStable()
  ) {
    return result;
  }
  const frozen = deepFreeze(result);
  cache.set(zodSchema, { result: frozen, objectGuards, collectionGuards });
  return frozen;
}
