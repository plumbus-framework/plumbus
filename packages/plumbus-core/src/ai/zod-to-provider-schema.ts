import type { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';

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
  shapeFn: () => unknown;
  expectedFields: ReadonlyArray<readonly [string, unknown]>;
}

interface CachedProviderSchemaEntry {
  result: ProviderJsonSchemaResult;
  objectGuards: readonly ObjectShapeGuard[];
}

const defaultSchemaCache = new WeakMap<z.ZodTypeAny, CachedProviderSchemaEntry>();
const keepConstraintsSchemaCache = new WeakMap<z.ZodTypeAny, CachedProviderSchemaEntry>();

function isPlainShapeObject(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isObjectGuardValid(guard: ObjectShapeGuard): boolean {
  const liveShape = guard.shapeFn();
  if (!isPlainShapeObject(liveShape)) return false;

  const liveKeys = Object.keys(liveShape);
  if (liveKeys.length !== guard.expectedFields.length) return false;

  for (let i = 0; i < guard.expectedFields.length; i += 1) {
    const field = guard.expectedFields[i];
    if (!field) return false;
    const [key, expectedValue] = field;
    if (liveKeys[i] !== key) return false;
    const desc = Object.getOwnPropertyDescriptor(liveShape, key);
    if (
      !desc ||
      !desc.enumerable ||
      desc.get !== undefined ||
      desc.set !== undefined ||
      desc.value !== expectedValue
    ) {
      return false;
    }
  }

  return true;
}

function areObjectGuardsValid(objectGuards: readonly ObjectShapeGuard[]): boolean {
  for (let i = 0; i < objectGuards.length; i += 1) {
    const guard = objectGuards[i];
    if (!guard || !isObjectGuardValid(guard)) return false;
  }
  return true;
}

function inspectSchemaForCache(
  schema: unknown,
  objectGuards: ObjectShapeGuard[],
  seen = new Set<unknown>(),
): boolean {
  if (typeof schema !== 'object' || schema === null) return true;
  if (seen.has(schema)) return true;
  seen.add(schema);

  const def = (schema as { _def?: unknown })._def;
  if (!isRecord(def)) return true;

  const typeName = def.typeName;
  if (typeName === 'ZodDefault' || typeName === 'ZodLazy' || typeName === 'ZodEffects') {
    return false;
  }

  switch (typeName) {
    case 'ZodObject': {
      const shapeFn: () => unknown =
        typeof def.shape === 'function' ? (def.shape as () => unknown) : () => def.shape;
      const shape = shapeFn();
      if (!isPlainShapeObject(shape)) return false;

      const keys = Object.keys(shape);
      const expectedFields: Array<readonly [string, unknown]> = [];
      for (let i = 0; i < keys.length; i += 1) {
        const key = keys[i];
        if (key === undefined) return false;
        const desc = Object.getOwnPropertyDescriptor(shape, key);
        if (!desc || !desc.enumerable || desc.get !== undefined || desc.set !== undefined) {
          return false;
        }
        expectedFields.push([key, desc.value]);
      }

      objectGuards.push({ shapeFn, expectedFields });

      for (let i = 0; i < expectedFields.length; i += 1) {
        const field = expectedFields[i];
        if (!field) return false;
        if (!inspectSchemaForCache(field[1], objectGuards, seen)) return false;
      }
      return inspectSchemaForCache(def.catchall, objectGuards, seen);
    }
    case 'ZodArray':
    case 'ZodBranded':
    case 'ZodPromise':
      return inspectSchemaForCache(def.type, objectGuards, seen);
    case 'ZodOptional':
    case 'ZodNullable':
    case 'ZodReadonly':
    case 'ZodCatch':
      return inspectSchemaForCache(def.innerType, objectGuards, seen);
    case 'ZodTuple': {
      if (Array.isArray(def.items)) {
        for (const item of def.items) {
          if (!inspectSchemaForCache(item, objectGuards, seen)) return false;
        }
      }
      return inspectSchemaForCache(def.rest, objectGuards, seen);
    }
    case 'ZodUnion':
    case 'ZodDiscriminatedUnion': {
      if (Array.isArray(def.options)) {
        for (const option of def.options) {
          if (!inspectSchemaForCache(option, objectGuards, seen)) return false;
        }
      }
      return true;
    }
    case 'ZodIntersection':
      return (
        inspectSchemaForCache(def.left, objectGuards, seen) &&
        inspectSchemaForCache(def.right, objectGuards, seen)
      );
    case 'ZodRecord':
    case 'ZodMap':
      return (
        inspectSchemaForCache(def.keyType, objectGuards, seen) &&
        inspectSchemaForCache(def.valueType, objectGuards, seen)
      );
    case 'ZodSet':
      return inspectSchemaForCache(def.valueType, objectGuards, seen);
    case 'ZodPipeline':
      return (
        inspectSchemaForCache(def.in, objectGuards, seen) &&
        inspectSchemaForCache(def.out, objectGuards, seen)
      );
    case 'ZodFunction':
      return (
        inspectSchemaForCache(def.args, objectGuards, seen) &&
        inspectSchemaForCache(def.returns, objectGuards, seen)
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
  const cached = cache.get(zodSchema);
  if (cached) {
    if (areObjectGuardsValid(cached.objectGuards)) {
      return cached.result;
    }
    cache.delete(zodSchema);
  }

  const objectGuards: ObjectShapeGuard[] = [];
  const isCacheable = inspectSchemaForCache(zodSchema, objectGuards);

  const raw = zodToJsonSchema(zodSchema, {
    $refStrategy: 'none',
    target: 'jsonSchema7',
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
  if (!isCacheable || state.hasDefault || !areObjectGuardsValid(objectGuards)) {
    return result;
  }
  const frozen = deepFreeze(result);
  cache.set(zodSchema, { result: frozen, objectGuards });
  return frozen;
}
